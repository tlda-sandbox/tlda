import Lean

open Lean Elab

private def syntaxKey (stx : Syntax) : Name × Nat × Nat :=
  (stx.getKind, (stx.getPos?.getD 0).byteIdx, (stx.getTailPos?.getD 0).byteIdx)

private def notationAtoms (stx : Syntax) : Array Syntax :=
  stx.getArgs.filter fun arg => arg.isAtom && (arg.getHeadInfo matches .original ..)

private def isProjectDeclaration (env : Environment) (name : Name) : Bool :=
  let standard := #[`Init, `Lean, `Std, `Mathlib, `Batteries, `Aesop, `Qq,
    `ProofWidgets, `Plausible, `ImportGraph, `LeanSearchClient, `Lake]
  !(env.getModuleIdxFor? name).any (fun i => standard.contains (env.header.moduleNames[i.toNat]!).getRoot)

private def isProjectNotation (env : Environment) (kind : Name) : Bool :=
  -- Notation and mixfix commands declare a named parser description. Local
  -- notations are private; the info tree retains their command's environment.
  let env := env.setExporting false
  match env.find? kind with
  | some info => isProjectDeclaration env kind &&
      (info.type.isConstOf ``ParserDescr || info.type.isConstOf ``TrailingParserDescr)
  | none => false

private def notationRows (tree : InfoTree) : IO (Array Json) := do
  let macros := tree.foldInfo (init := ({} : Std.HashSet (Name × Nat × Nat))) fun ctx info keys =>
    match info with
    | .ofMacroExpansionInfo mi =>
      if isProjectNotation ctx.env mi.stx.getKind then keys.insert (syntaxKey mi.stx) else keys
    | _ => keys
  tree.foldInfoM (init := #[]) fun ctx info rows => do
    let .ofTermInfo ti := info | return rows
    unless !ti.isBinder && macros.contains (syntaxKey ti.stx) do return rows
    let atoms := notationAtoms ti.stx
    if atoms.isEmpty then return rows
    let some (expansion, type, elaboratedType, head) ← ti.runMetaM ctx do
      let expr ← instantiateMVars ti.expr
      if expr.hasMVar || expr.isSyntheticSorry then return none
      let elaborated ← instantiateMVars (← Meta.inferType expr)
      let unfolded ← instantiateMVars (← Meta.withReducible <| Meta.whnf elaborated)
      if elaborated.hasMVar || unfolded.hasMVar then return none
      let type := (← Meta.ppExpr unfolded).pretty
      let elaboratedType ← if elaborated == unfolded then pure type else (·.pretty) <$> Meta.ppExpr elaborated
      -- Keep familiar notation in the expansion unless it folds back to this
      -- notation or to another local alias.
      let expansion ← PrettyPrinter.ppExprWithInfos expr (delab := do
        let term ← PrettyPrinter.Delaborator.delab
        if term.raw.getKind == ti.stx.getKind || isPrivateName term.raw.getKind then
          withOptions (pp.notation.set · false) PrettyPrinter.Delaborator.delab
        else pure term)
      return some (expansion.fmt.pretty, type, elaboratedType, expr.getAppFn.constName?.map Name.toString)
      | return rows
    return atoms.foldl (init := rows) fun acc atom => Id.run do
      let some start := atom.getPos? | return acc
      let some stop := atom.getTailPos? | return acc
      let first := ctx.fileMap.utf8PosToLspPos start
      let last := ctx.fileMap.utf8PosToLspPos stop
      if first.line != last.line || first.character >= last.character then return acc
      return acc.push <| Json.mkObj <| [
        ("line", toJson (first.line + 1)), ("start", toJson first.character), ("end", toJson last.character),
        ("expansion", toJson expansion), ("type", toJson type)] ++
        (if elaboratedType == type then [] else [("elaboratedType", toJson elaboratedType)]) ++
        (head.toList.map fun name => ("head", toJson name))

/-! The type of every term Lean elaborated, by source range: what a hover shows.

The terms kept and the text for each follow Lean's own hover
(`InfoTree.hoverableInfoAtM?` and `Info.fmtHover?`, Lean/Elab/InfoTree/Util.lean):
a term or field info whose syntax has a source range of its own, as
`term : type`, or a constant's signature. A reader picks the smallest range
under the pointer; where two infos share a range, the one Lean's hover prefers
is kept (a constant over a variable, then the inner one). -/

private structure TermTable where
  /-- Source byte range → row index. -/
  index : Std.HashMap (Nat × Nat) Nat := {}
  /-- line (1-based), start, end line, end (UTF-16 columns), text, whether a variable. -/
  rows : Array (Nat × Nat × Nat × Nat × String × Bool) := #[]

/-- A printed term longer than this is left out: each enclosing subterm would repeat it. -/
private def termTextLimit := 60
private def typeTextLimit := 1500
private def hoverWidth := 80

private def clipText (text : String) (limit : Nat) : String :=
  if text.length ≤ limit then text else (text.take limit).toString ++ " …"

private def isAtomicFormat : Format → Bool
  | .text _ => true
  | .group f _ => isAtomicFormat f
  | .nest _ f => isAtomicFormat f
  | .tag _ f => isAtomicFormat f
  | _ => false

/-- The hover line for an info, and whether it is a variable's. `span` is the
length of its source in bytes. -/
private def hoverText (ctx : ContextInfo) (info : Info) (span : Nat) : IO (Option (String × Bool)) := do
  try
    match info with
    | .ofTermInfo ti => ti.runMetaM ctx do
      let e ← instantiateMVars ti.expr
      if e.isSyntheticSorry || e.isSort then return none
      let type ← instantiateMVars (← Meta.inferType e)
      if let .const c _ := e then
        return some (clipText ((← PrettyPrinter.ppSignature c).fmt.pretty hoverWidth) typeTextLimit, false)
      let typeText := clipText ((← Meta.ppExpr type).pretty hoverWidth) typeTextLimit
      -- Lean's hover prints the term where it is displayable, a variable, or
      -- atomic. A deep term that is none of these (a proof) is not printed
      -- to find out; a long source cannot print short.
      let printable := span ≤ 4 * termTextLimit && (ti.isDisplayableTerm || e.isFVar || e.approxDepth.toNat ≤ 6)
      let term? ← if !printable then pure none else do
        let fmt ← Meta.ppExpr e
        let lctx ← getLCtx
        let shown := ti.isDisplayableTerm || (match e with
          | .fvar id => (lctx.find? id).any (!·.userName.hasMacroScopes)
          | _ => isAtomicFormat fmt)
        pure (if shown then some (fmt.pretty hoverWidth) else none)
      let term : String := match term? with
        | some (text : String) => if text.length ≤ termTextLimit && !text.contains '\n' then text else "⋯"
        | none => "⋯"
      return some (s!"{term} : {typeText}", e.isFVar)
    | .ofFieldInfo fi => ctx.runMetaM fi.lctx do
      let type ← instantiateMVars (← Meta.inferType fi.val)
      return some (s!"{fi.fieldName} : {clipText ((← Meta.ppExpr type).pretty hoverWidth) typeTextLimit}", false)
    | _ => return none
  catch _ => return none

private def termRows (tree : InfoTree) (table : TermTable) : IO TermTable :=
  tree.foldInfoM (init := table) fun ctx info table => do
    unless info matches .ofTermInfo _ | .ofFieldInfo _ do return table
    if info.stx.isOfKind nullKind then return table
    let some range := info.stx.getRange? (canonicalOnly := true) | return table
    let key := (range.start.byteIdx, range.stop.byteIdx)
    if key.2 ≤ key.1 then return table
    let known := table.index[key]?
    let isVariable := info matches .ofTermInfo { expr := .fvar .., .. }
    -- A constant at this range stays over a variable found there later.
    if isVariable && known.any (fun i => !table.rows[i]!.2.2.2.2.2) then return table
    let some (text, isVariable) ← hoverText ctx info (key.2 - key.1) | return table
    let first := ctx.fileMap.utf8PosToLspPos range.start
    let last := ctx.fileMap.utf8PosToLspPos range.stop
    let row := (first.line + 1, first.character, last.line + 1, last.character, text, isVariable)
    match known with
    | some i => return { table with rows := table.rows.set! i row }
    | none => return { index := table.index.insert key table.rows.size, rows := table.rows.push row }

private def termsJson (table : TermTable) : Json := Id.run do
  let mut texts : Array String := #[]
  let mut indexOf : Std.HashMap String Nat := {}
  let mut places : Array Json := #[]
  for (line, start, endLine, stop, text, _) in table.rows do
    let i ← match indexOf[text]? with
      | some i => pure i
      | none =>
        indexOf := indexOf.insert text texts.size
        texts := texts.push text
        pure (texts.size - 1)
    places := places.push (toJson #[line, start, endLine, stop, i])
  return Json.mkObj [("texts", toJson texts), ("at", Json.arr places)]

private def projectDefinition? (env : Environment) (name : Name) : Option DefinitionVal :=
  if !isProjectDeclaration env name then none
  else match env.find? name with
    | some (.defnInfo info) => some info
    | _ => none

private partial def unfoldAlias (env : Environment) (term : Expr) (seen : NameSet := {}) : Expr := Id.run do
  let term := term.consumeMData
  let .const name levels := term.getAppFn | return term
  if seen.contains name then return term
  let some info := projectDefinition? env name | return term
  let value := info.value.instantiateLevelParams info.levelParams levels
  return unfoldAlias env (value.beta term.getAppArgs) (seen.insert name)

private def aliasBodies (env : Environment) : MetaM Json := do
  let mut bodies := []
  for (name, constant) in env.constants.map₂ do
    let .defnInfo info := constant | continue
    if name.isInternal then continue
    let body ← Meta.lambdaTelescope info.value fun _ body => do
      let unfolded := unfoldAlias env body
      if unfolded == body.consumeMData then return none
      -- Keep the target's lambda names and name any remaining function arguments.
      let shown ← Meta.lambdaTelescope unfolded fun args body => do
        Meta.forallTelescope (← Meta.inferType body) fun extra _ =>
          Meta.mkLambdaFVars (args ++ extra) (mkAppN body extra)
      return some (← withOptions (pp.funBinderTypes.set · true) (Meta.ppExpr shown)).pretty
    if let some body := body then bodies := (name.toString, toJson body) :: bodies
  return Json.mkObj bodies

def main (args : List String) : IO Unit := do
  let [file, moduleName] := args | throw <| IO.userError "expected a Lean source path and module name"
  unsafe Lean.enableInitializersExecution
  let ctx := Parser.mkInputContext (← IO.FS.readFile file) file
  let snap ← Language.Lean.process (fun stx => return .ok {
    mainModuleName := moduleName.toName, isModule := stx.isModule, imports := stx.imports, opts := {}
  }) none { ctx with }
  let some trees := (Language.Lean.foldCmdSnaps? snap #[] fun acc cmd =>
    match cmd.elabSnap.infoTreeSnap.get.infoTree? with
    | some tree => acc.push tree
    | none => acc)
    | throw <| IO.userError s!"{file}: Lean produced no command snapshots"
  for node in (Language.toSnapshotTree snap).getAll do
    for message in node.diagnostics.msgLog.toList do
      if message.severity == .error then
        throw <| IO.userError s!"{file}:{message.pos.line}:{message.pos.column}: {← message.data.toString}"
  let rows ← trees.foldlM (fun acc tree => return acc ++ (← notationRows tree)) #[]
  IO.println <| "tlda-notations " ++ (toJson rows).compress
  let terms ← trees.foldlM (fun table tree => termRows tree table) {}
  IO.println <| "tlda-terms " ++ (termsJson terms).compress
  let some state := Language.Lean.waitForFinalCmdState? snap
    | throw <| IO.userError s!"{file}: Lean produced no final command state"
  let env := state.env.setExporting false
  let (bodies, _) ← (aliasBodies env).run'.toIO { fileName := file, fileMap := ctx.fileMap } { env }
  IO.println <| "tlda-alias-bodies " ++ bodies.compress

import Lean

open Lean Elab

private def syntaxKey (stx : Syntax) : Name × Nat × Nat :=
  (stx.getKind, (stx.getPos?.getD 0).byteIdx, (stx.getTailPos?.getD 0).byteIdx)

private def notationAtoms (stx : Syntax) : Array Syntax :=
  stx.getArgs.filter fun arg => arg.isAtom && (arg.getHeadInfo matches .original ..)

private def notationRows (tree : InfoTree) : IO (Array Json) := do
  let macros := tree.foldInfo (init := ({} : Std.HashSet (Name × Nat × Nat))) fun _ info keys =>
    match info with
    | .ofMacroExpansionInfo mi => keys.insert (syntaxKey mi.stx)
    | _ => keys
  tree.foldInfoM (init := #[]) fun ctx info rows => do
    let .ofTermInfo ti := info | return rows
    let atoms := notationAtoms ti.stx
    unless !ti.isBinder && !atoms.isEmpty && macros.contains (syntaxKey ti.stx) do return rows
    let some (expansion, type, head) ← ti.runMetaM ctx do
      let expr ← instantiateMVars ti.expr
      if expr.hasMVar || expr.isSyntheticSorry then return none
      let type ← instantiateMVars (← Meta.withReducible <| Meta.whnf (← Meta.inferType expr))
      if type.hasMVar then return none
      let printedType ← Meta.ppExpr type
      -- Keep familiar notation in the expansion unless it folds back to this
      -- notation or to another local alias.
      let expansion ← PrettyPrinter.ppExprWithInfos expr (delab := do
        let term ← PrettyPrinter.Delaborator.delab
        if term.raw.getKind == ti.stx.getKind || isPrivateName term.raw.getKind then
          withOptions (pp.notation.set · false) PrettyPrinter.Delaborator.delab
        else pure term)
      return some (expansion.fmt.pretty, printedType.pretty, expr.getAppFn.constName?.map Name.toString)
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
        (head.toList.map fun name => ("head", toJson name))

private def projectDefinition? (env : Environment) (name : Name) : Option DefinitionVal :=
  let standard := #[`Init, `Lean, `Std, `Mathlib, `Batteries, `Aesop, `Qq,
    `ProofWidgets, `Plausible, `ImportGraph, `LeanSearchClient, `Lake]
  if (env.getModuleIdxFor? name).any (fun i => standard.contains (env.header.moduleNames[i.toNat]!).getRoot) then
    none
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
  let some state := Language.Lean.waitForFinalCmdState? snap
    | throw <| IO.userError s!"{file}: Lean produced no final command state"
  let env := state.env.setExporting false
  let (bodies, _) ← (aliasBodies env).run'.toIO { fileName := file, fileMap := ctx.fileMap } { env }
  IO.println <| "tlda-alias-bodies " ++ bodies.compress

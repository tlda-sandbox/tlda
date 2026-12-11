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

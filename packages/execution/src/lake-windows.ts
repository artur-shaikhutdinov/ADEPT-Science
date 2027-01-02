// Lean 4.37.1 uses a null stdin for Lake's compiler subprocess. On Windows
// Server the sandbox can deny NUL. Run inside lake env with an empty pipe,
// retaining the exact compiler, read-only sources and process tree limits.
// Restrict this adapter to default libraries without custom build options.
export function simpleLakeLibraries(config: string, modules: string[]) {
  const lines = config
    .split(/\r?\n/)
    .map(s => s.replace(/#.*/, "").trim())
    .filter(Boolean);
  if (!/^name\s*=\s*"[a-zA-Z_][\w-]*"$/.test(lines.shift() ?? "")) return false;
  if (!lines.length || lines.length % 2) return false;
  const roots = new Set(lines.filter((_, i) => i % 2).map(line => line.split('"')[1]));
  return (
    modules.every(file => roots.has(file.split(/[./]/)[0])) &&
    lines.every((line, i) => (i % 2 ? /^name\s*=\s*"[A-Za-z_]\w*"$/.test(line) : line === "[[lean_lib]]"))
  );
}

export const windowsLakeDriver = String.raw`import Lean.Elab.Import
open Lean System

partial def buildSelected (root : FilePath) (sources : List String) (stack done : List String)
    (file : String) : IO (List String) := do
  if done.contains file then return done
  if stack.contains file then throw <| IO.userError s!"Cyclic import: {file}"
  let src := root / file
  let (imports, _, _) ← Lean.Elab.parseImports (← IO.FS.readFile src) (some file)
  let mut compiled := done
  for imp in imports do
    let dep := imp.module.toString.replace "." "/" ++ ".lean"
    if sources.contains dep then
      compiled ← buildSelected root sources (file :: stack) compiled dep
  let output := FilePath.mk ".lake/build/lib/lean" / (FilePath.mk file).withExtension "olean"
  if let some dir := output.parent then IO.FS.createDirAll dir
  let args := #["-j1", "-R", root.toString, src.toString, "-o", output.toString]
  let r ← IO.Process.output {cmd := (← IO.appPath).toString, args} (some "")
  IO.print r.stdout
  (← IO.getStderr).putStr r.stderr
  if r.exitCode != 0 then throw <| IO.userError s!"Compiler failed: {file}"
  return file :: compiled

def main (files : List String) : IO Unit := do
  let some file := files.head? | throw <| IO.userError "Missing entry"
  let some dir ← IO.getEnv "ADEPT_INPUT_DIR" | throw <| IO.userError "Missing input"
  let index := FilePath.mk dir / "_adept-modules.txt"
  let deps ← if ← index.pathExists then do pure ((← IO.FS.readFile index).splitOn "\n") else pure []
  discard <| buildSelected (FilePath.mk dir) (files ++ deps) [] [] file
`;

export const notebookMathlibDriver = String.raw`import Lean.Elab.Import
open Lean System

partial def buildDeps (root : FilePath) (sources : List String) (stack done : List String)
    (file : String) : IO (List String) := do
  if done.contains file then return done
  if stack.contains file then throw <| IO.userError s!"Cyclic import: {file}"
  let src := root / file
  let (imports, _, _) ← Lean.Elab.parseImports (← IO.FS.readFile src) (some file)
  let mut compiled := done
  for imp in imports do
    let dep := imp.module.toString.replace "." "/" ++ ".lean"
    if sources.contains dep then
      compiled ← buildDeps root sources (file :: stack) compiled dep
  let output := FilePath.mk ".lake/build/lib/lean" / (FilePath.mk file).withExtension "olean"
  if let some dir := output.parent then IO.FS.createDirAll dir
  let args := #["-j1", "-R", root.toString, src.toString, "-o", output.toString]
  let r ← IO.Process.output {cmd := (← IO.appPath).toString, args} (some "")
  if r.exitCode != 0 then
    (← IO.getStderr).putStr r.stdout
    (← IO.getStderr).putStr r.stderr
    throw <| IO.userError s!"Compiler failed: {file}"
  return file :: compiled

def main (files : List String) : IO Unit := do
  let some file := files.head? | throw <| IO.userError "Missing entry"
  let some dir ← IO.getEnv "ADEPT_INPUT_DIR" | throw <| IO.userError "Missing input"
  let root := FilePath.mk dir
  let index := root / "_adept-modules.txt"
  let deps ← if ← index.pathExists then do pure ((← IO.FS.readFile index).splitOn "\n") else pure []
  let sources := files ++ deps
  let src := root / file
  let (imports, _, _) ← Lean.Elab.parseImports (← IO.FS.readFile src) (some file)
  let mut compiled : List String := []
  for imp in imports do
    let dep := imp.module.toString.replace "." "/" ++ ".lean"
    if sources.contains dep then
      compiled ← buildDeps root sources [file] compiled dep
  let args := #["--json", "-j1", "-R", root.toString, src.toString]
  let r ← IO.Process.output {cmd := (← IO.appPath).toString, args} (some "")
  IO.print r.stdout
  (← IO.getStderr).putStr r.stderr
  if r.exitCode != 0 then IO.Process.exit r.exitCode.toUInt8
`;

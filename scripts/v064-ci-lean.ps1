$ErrorActionPreference = 'Stop'
$env:ADEPT_HOST_DIR = Join-Path $env:RUNNER_TEMP 'lean-host'
node src/cli.ts lean install
if ($LASTEXITCODE) { throw 'Lean installation or sandbox control failed' }
$prefix = Join-Path $env:ADEPT_HOST_DIR 'toolchains/lean-4.37.1'
$digest = Get-Content -LiteralPath (Join-Path $prefix 'lean.sha256')
"ADEPT_TEST_LEAN_PREFIX=$prefix" | Add-Content $env:GITHUB_ENV
"ADEPT_TEST_LEAN_DIGEST=$digest" | Add-Content $env:GITHUB_ENV
# A changing upstream manifest must never change the reviewed dependency graph.
node src/cli.ts lean mathlib 7414828739809d1f6dbec12cbb8060fb32245d94a957f3889f21ea93ca38d402
if ($LASTEXITCODE) { throw 'Mathlib source verification failed' }
"ADEPT_TEST_MATHLIB=$env:ADEPT_HOST_DIR" | Add-Content $env:GITHUB_ENV

$ErrorActionPreference = 'Stop'
$version = '4.37.1'
$platform = switch ("$env:RUNNER_OS-$env:RUNNER_ARCH") {
    'Windows-X64' { 'windows' }
    'Linux-X64' { 'linux' }
    'macOS-X64' { 'darwin' }
    'macOS-ARM64' { 'darwin_aarch64' }
    default { throw "Unsupported Lean target" }
}
$checksums = @{
    windows = '9d68c16e1b2c98cc7ffd6540ffaa1c4bc58cb0690263a7d7c892fe9d329df463'
    linux = 'dd354d8f12414de3ca9c53290c70c38f4272bd6d6c9b659da24fd3438873bea1'
    darwin = 'ec5de78c1ee5749b68de230e7181211d99ab79517b674d63f05ddeee94682b27'
    darwin_aarch64 = '0df6123af7fc756bd9f5688afebf700f1bf6412d997e581b27e341afb45c8a75'
}
$extension = if ($IsWindows) { 'zip' } else { 'tar.zst' }
$folder = "lean-$version-$platform"
$cache = Join-Path $env:RUNNER_TEMP 'lean-archives'
New-Item -ItemType Directory -Force -Path $cache | Out-Null
$archive = Join-Path $cache "$folder.$extension"
if (!(Test-Path -LiteralPath $archive)) {
    curl --retry 3 -fsSL "https://github.com/leanprover/lean4/releases/download/v$version/$folder.$extension" -o $archive
    if ($LASTEXITCODE) { throw 'Lean download failed' }
}
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $checksums[$platform]) { throw 'Unexpected Lean archive digest' }
tar -xf $archive -C $env:RUNNER_TEMP
if ($LASTEXITCODE) { throw 'Lean extraction failed' }
$prefix = Join-Path $env:RUNNER_TEMP $folder
$binary = if ($IsWindows) { 'bin/lean.exe' } else { 'bin/lean' }
$digest = (Get-FileHash -LiteralPath (Join-Path $prefix $binary) -Algorithm SHA256).Hash.ToLowerInvariant()
"ADEPT_TEST_LEAN_PREFIX=$prefix" | Add-Content $env:GITHUB_ENV
"ADEPT_TEST_LEAN_DIGEST=$digest" | Add-Content $env:GITHUB_ENV

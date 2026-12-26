[CmdletBinding()]
param(
    [Parameter(Position=0,Mandatory=$true)]
    [ValidateSet('Dev','Build','Test','Integration','Package')][string]$Action,
    [ValidateSet('x64','ia32')][string]$Arch='x64'
)
$ErrorActionPreference='Stop'
$root = Split-Path $PSScriptRoot -Parent
Set-Location -LiteralPath $root
$localTools = Join-Path $root 'artifacts\rust-env\opai-env.ps1'
if (-not (Get-Command cargo.exe -ErrorAction SilentlyContinue) -and (Test-Path -LiteralPath $localTools)) {
    . $localTools
}
if (-not (Get-Command cargo.exe -ErrorAction SilentlyContinue)) {
    throw 'Install Rust 1.77.2 and the Visual Studio C++ build tools with a Windows SDK.'
}
$hostLine = rustc -vV | Where-Object { $_ -like 'host: *' }
$hostTarget = $hostLine.Substring(6)
$cpu = if ($Arch -eq 'ia32') { 'i686' } else { 'x86_64' }
$target = "$cpu-pc-windows-" + $hostTarget.Split('-')[-1]
$flags = @('--manifest-path','src-rust/Cargo.toml','--locked')
if (-not $env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR = Join-Path $root 'artifacts\rust-build' }
$output = $env:CARGO_TARGET_DIR
if ($target -ne $hostTarget) {
    $flags += @('--target',$target)
    $output = Join-Path $output $target
}
if ($Action -in 'Test','Integration') {
    $env:OPAI_DATA_DIR = Join-Path $root 'artifacts\rust-test-state'
    $testFlags = @('--test-threads=1')
    if ($Action -eq 'Integration') { $testFlags += '--include-ignored' }
    & cargo.exe test @flags -- @testFlags
    exit $LASTEXITCODE
}
$mode = 'debug'
if ($Action -ne 'Dev') { $flags += '--release'; $mode = 'release' }
# A cross build can otherwise pick the host's ld.exe before the i686 linker.
$mingw = Join-Path (rustc --print sysroot) "lib\rustlib\$target\bin\self-contained"
if ($target -ne $hostTarget -and $target.EndsWith('-gnu') -and (Test-Path -LiteralPath "$mingw\ld.exe")) {
    $env:Path = "$mingw;$env:Path"
    & cargo.exe rustc @flags -- -Clink-self-contained=yes "-Clink-arg=-B$mingw/"
} else {
    & cargo.exe build @flags
}
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$output = Join-Path $output $mode
$destination = Join-Path $root "dist\rust-$Arch"
if ($Action -eq 'Dev') { $destination = $output }
[IO.Directory]::CreateDirectory($destination) | Out-Null
if ($target.EndsWith('-gnu')) {
    $loaderArch = if ($Arch -eq 'ia32') { 'x86' } else { 'x64' }
    $loader = Get-ChildItem -Path "$output\build\webview2-com-sys-*\out\$loaderArch\WebView2Loader.dll" -File |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if (-not $loader) { throw 'WebView2Loader.dll was not found.' }
    Copy-Item -LiteralPath $loader.FullName -Destination $destination -Force
}
$app = Join-Path $destination 'opai.exe'
if ($Action -eq 'Dev') {
    & $app
    exit $LASTEXITCODE
}
$version = (Get-Content package.json -Raw -Encoding UTF8 | ConvertFrom-Json).version
& node.exe scripts/resource.mjs (Join-Path $output 'opai.exe') $app $version
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Output $app
if ($Action -eq 'Package') {
    & "$PSScriptRoot\package-windows.ps1" -SourceDir $destination -Version $version -Arch $Arch
}

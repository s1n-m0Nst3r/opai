[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$SourceDir,
    [Parameter(Mandatory = $true)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [Parameter(Mandatory = $true)][ValidateSet('x64', 'ia32')][string]$Arch,
    [string]$OutputDir = (Join-Path $PSScriptRoot '..\dist')
)

$ErrorActionPreference = 'Stop'
$Arch = $Arch.ToLowerInvariant()

function Find-MakeNsis {
    $command = Get-Command -Name makensis.exe -CommandType Application -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($command) { return $command.Source }

    $locations = @($env:NSIS_HOME, $env:NSISDIR)
    foreach ($base in @($env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'))) {
        if ($base) { $locations += Join-Path $base 'NSIS' }
    }
    foreach ($location in $locations) {
        if (-not $location) { continue }
        foreach ($file in @('Bin\makensis.exe', 'makensis.exe')) {
            $candidate = Join-Path $location $file
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
        }
    }

    # Machines that built the former Electron distribution may already have NSIS 3.
    foreach ($cache in @($env:ELECTRON_BUILDER_CACHE, "$env:LOCALAPPDATA\electron-builder\Cache")) {
        if (-not $cache -or -not (Test-Path -LiteralPath $cache -PathType Container)) { continue }
        $compiler = Get-ChildItem -LiteralPath $cache -Directory -Filter 'nsis-*' |
            Get-ChildItem -Recurse -File -Filter 'makensis.exe' |
            Where-Object { $_.Directory.Name -eq 'Bin' } |
            Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
        if ($compiler) { return $compiler.FullName }
    }
}

function Assert-PackageArchitecture([string]$FilePath) {
    $reader = [System.IO.BinaryReader]::new([System.IO.File]::OpenRead($FilePath))
    try {
        if ($reader.ReadUInt16() -ne 0x5A4D) { throw "Not a Windows executable: $FilePath" }
        $reader.BaseStream.Position = 0x3C
        $offset = $reader.ReadUInt32()
        $reader.BaseStream.Position = $offset
        if ($reader.ReadUInt32() -ne 0x4550) { throw "Missing PE header: $FilePath" }
        $expected = if ($Arch -eq 'x64') { 0x8664 } else { 0x014C }
        if ($reader.ReadUInt16() -ne $expected) { throw "Expected $Arch binary: $FilePath" }
    } finally {
        $reader.Dispose()
    }
}

$source = (Resolve-Path -LiteralPath $SourceDir).ProviderPath
Assert-PackageArchitecture (Join-Path $source 'opai.exe')
$loader = Join-Path $source 'WebView2Loader.dll'
$hasLoader = Test-Path -LiteralPath $loader -PathType Leaf
if ($hasLoader) { Assert-PackageArchitecture $loader }
$compiler = Find-MakeNsis
if (-not $compiler) {
    throw "NSIS 3 is required. Add makensis.exe to PATH or set NSIS_HOME. The portable files remain in $source"
}

$output = [System.IO.Directory]::CreateDirectory($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDir))
$destination = Join-Path $output.FullName "opai-Setup-$Version-$Arch.exe"
$temporary = Join-Path $output.FullName ("opai-setup-" + [guid]::NewGuid().ToString('N') + ".tmp")
$icon = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\build\icon.ico')).ProviderPath
$options = @(
    '/V2', '/WX', '/INPUTCHARSET', 'UTF8',
    "/DSOURCE_DIR=$source", "/DSETUP_PATH=$temporary", "/DAPP_ICON=$icon",
    "/DAPP_VERSION=$Version", "/DAPP_ARCH=$Arch"
)
if ($hasLoader) { $options += '/DHAS_LOADER' }
try {
    & $compiler @options (Join-Path $PSScriptRoot 'opai.nsi')
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $temporary -PathType Leaf)) {
        throw "NSIS failed ($LASTEXITCODE). The portable files remain in $source"
    }
    Move-Item -LiteralPath $temporary -Destination $destination -Force
    Write-Output $destination
} finally {
    if (Test-Path -LiteralPath $temporary -PathType Leaf) {
        Remove-Item -LiteralPath $temporary -Force
    }
}

param([string]$RequestJson)

# Reads the machine UUID from Win32_ComputerSystemProduct. The raw value is returned verbatim:
# normalisation and placeholder rejection belong to machine.ts, which is unit tested.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding
$modern = $PSVersionTable.PSVersion.Major -ge 3
$legacyJson = $null
if (-not $modern) {
    [void][Reflection.Assembly]::LoadWithPartialName('System.Web.Extensions')
    $legacyJson = New-Object System.Web.Script.Serialization.JavaScriptSerializer
    $legacyJson.MaxJsonLength = 65536
}

function Read-Json([string]$data) {
    if ($null -ne $legacyJson) { return $legacyJson.DeserializeObject($data) }
    return (ConvertFrom-Json -InputObject $data)
}

function Write-Json($data) {
    if ($null -ne $legacyJson) { [Console]::Write($legacyJson.Serialize($data)); return }
    [Console]::Write((ConvertTo-Json -InputObject $data -Depth 6 -Compress))
}

try {
    $request = Read-Json $RequestJson
    if ($request.action -ne 'uuid') { throw 'INVALID_REQUEST' }
    $product = $null
    if ($modern) {
        $product = Get-CimInstance -ClassName 'Win32_ComputerSystemProduct' -ErrorAction Stop |
            Select-Object -First 1
    }
    if ($null -eq $product) {
        $product = Get-WmiObject -Class 'Win32_ComputerSystemProduct' -ErrorAction Stop |
            Select-Object -First 1
    }
    $uuid = ''
    if ($null -ne $product) { $uuid = [string]$product.UUID }
    Write-Json @{ ok = $true; data = @{ uuid = $uuid } }
} catch {
    $cause = $_.Exception
    while ($null -ne $cause.InnerException) { $cause = $cause.InnerException }
    $message = $cause.Message
    if ($message -notmatch '^[A-Z_]+$') { $message = 'UNAVAILABLE' }
    Write-Json @{ ok = $false; error = $message }
}

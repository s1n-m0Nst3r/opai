param([string]$RequestJson)

# DPAPI protection for the backup source credential.
#
# .NET's ProtectedData.Protect / Unprotect wrap CryptProtectData / CryptUnprotectData and pass
# CRYPTPROTECT_UI_FORBIDDEN unconditionally, so no UI (and no prompt) can ever appear - this is
# equivalent to the flag being specified explicitly, and it is the only way the API can be
# called from a non-interactive process. The scope is LocalMachine
# (CRYPTPROTECT_LOCAL_MACHINE): the blob is readable on the same machine by the application
# running under any account, which is required for a machine-wide backup catalog.
#
# Input and output are base64 inside the stdin JSON, stdout carries only JSON, and both sides
# are size limited: the credential JSON is tiny, anything above 64 KiB is rejected.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding
$maxBytes = 65536
$legacyJson = $null
if ($PSVersionTable.PSVersion.Major -lt 3) {
    [void][Reflection.Assembly]::LoadWithPartialName('System.Web.Extensions')
    $legacyJson = New-Object System.Web.Script.Serialization.JavaScriptSerializer
    $legacyJson.MaxJsonLength = 1048576
}

function Read-Json([string]$data) {
    if ($null -ne $legacyJson) { return $legacyJson.DeserializeObject($data) }
    return (ConvertFrom-Json -InputObject $data)
}

function Write-Json($data) {
    if ($null -ne $legacyJson) { [Console]::Write($legacyJson.Serialize($data)); return }
    [Console]::Write((ConvertTo-Json -InputObject $data -Depth 6 -Compress))
}

function Protect-Bytes([byte[]]$data, [byte[]]$entropy) {
    return [System.Security.Cryptography.ProtectedData]::Protect(
        $data,
        $entropy,
        [System.Security.Cryptography.DataProtectionScope]::LocalMachine)
}

function Unprotect-Bytes([byte[]]$data, [byte[]]$entropy) {
    return [System.Security.Cryptography.ProtectedData]::Unprotect(
        $data,
        $entropy,
        [System.Security.Cryptography.DataProtectionScope]::LocalMachine)
}

try {
    # System.Security is not loaded into the default session state; on CLR 2 that needs the
    # partial assembly load before the ProtectedData type can be resolved.
    [void][Reflection.Assembly]::LoadWithPartialName('System.Security')
    $dataType = 'System.Security.Cryptography.ProtectedData' -as [type]
    if ($null -eq $dataType) { throw 'DPAPI_UNAVAILABLE' }

    $request = Read-Json $RequestJson
    $action = [string]$request.action
    $encoded = [string]$request.data
    if (-not $encoded) { throw 'INVALID_DATA' }
    $data = [Convert]::FromBase64String($encoded)
    if ($data.Length -eq 0) { throw 'INVALID_DATA' }
    if ($data.Length -gt $maxBytes) { throw 'DATA_TOO_LARGE' }
    $entropy = $null
    $entropyText = [string]$request.entropy
    if ($entropyText) { $entropy = [Convert]::FromBase64String($entropyText) }

    if ($action -eq 'protect') {
        $output = Protect-Bytes $data $entropy
    } elseif ($action -eq 'unprotect') {
        $output = Unprotect-Bytes $data $entropy
    } else {
        throw 'INVALID_REQUEST'
    }

    if ($null -eq $output -or $output.Length -eq 0) { throw 'DPAPI_EMPTY' }
    if ($output.Length -gt $maxBytes) { throw 'DATA_TOO_LARGE' }
    Write-Json @{ ok = $true; data = @{ value = [Convert]::ToBase64String($output) } }
} catch {
    $cause = $_.Exception
    while ($null -ne $cause.InnerException) { $cause = $cause.InnerException }
    $message = $cause.Message
    if ($cause -is [System.Security.Cryptography.CryptographicException]) {
        $message = 'DPAPI_FAILED'
    } elseif ($cause -is [FormatException]) {
        $message = 'INVALID_DATA'
    } elseif ($message -notmatch '^[A-Z_]+$') {
        $message = 'DPAPI_FAILED'
    }
    Write-Json @{ ok = $false; error = $message }
}

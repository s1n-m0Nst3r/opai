param([string]$RequestJson)

# Volume / logical disk queries. Written to run on inbox PowerShell 2 (Windows 7) as well as
# PowerShell 5.1: CIM cmdlets are used when available, otherwise the WMI equivalents are used,
# and JSON is produced with JavaScriptSerializer on PowerShell 2 (no ConvertTo-Json there).
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding
$invariant = [Globalization.CultureInfo]::InvariantCulture
$modern = $PSVersionTable.PSVersion.Major -ge 3
$legacyJson = $null
if (-not $modern) {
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
    [Console]::Write((ConvertTo-Json -InputObject $data -Depth 8 -Compress))
}

function Get-Records([string]$className, [string]$filter) {
    if ($modern) {
        if ($filter) { return @(Get-CimInstance -ClassName $className -Filter $filter -ErrorAction Stop) }
        return @(Get-CimInstance -ClassName $className -ErrorAction Stop)
    }
    if ($filter) { return @(Get-WmiObject -Class $className -Filter $filter -ErrorAction Stop) }
    return @(Get-WmiObject -Class $className -ErrorAction Stop)
}

# Drive roots keep their trailing separator; nothing else does.
function Format-Root([string]$value) {
    if (-not $value) { return '' }
    if ($value.EndsWith('\')) { return $value }
    return $value + '\'
}

function Get-DriveList() {
    $volumes = @{}
    foreach ($volume in (Get-Records 'Win32_Volume' '')) {
        $letter = [string]$volume.DriveLetter
        if ($letter) { $volumes[$letter.ToUpperInvariant()] = $volume }
    }
    $list = New-Object System.Collections.ArrayList
    foreach ($disk in (Get-Records 'Win32_LogicalDisk' 'DriveType=3')) {
        $letter = ([string]$disk.DeviceID).ToUpperInvariant()
        $volume = $null
        if ($volumes.ContainsKey($letter)) { $volume = $volumes[$letter] }
        $record = @{
            root = (Format-Root ([string]$disk.DeviceID))
            label = [string]$disk.VolumeName
            fileSystem = [string]$disk.FileSystem
            totalBytes = 0
            freeBytes = 0
            serial = ''
            volume = ''
        }
        if ($null -ne $disk.Size) { $record.totalBytes = [double]$disk.Size }
        if ($null -ne $disk.FreeSpace) { $record.freeBytes = [double]$disk.FreeSpace }
        if ($null -ne $volume) {
            $record.volume = [string]$volume.DeviceID
            $record.serial = [string]$volume.SerialNumber
        }
        if (-not $record.serial) { $record.serial = [string]$disk.VolumeSerialNumber }
        [void]$list.Add($record)
    }
    return $list.ToArray()
}

# Maps a path to its volume GUID (\?\Volume{...}\) and serial number. Volumes mounted in a
# folder are matched by the longest path prefix; drive letters are never hard coded.
function Get-VolumeIdentity([string]$path) {
    if (-not $path -or -not [IO.Path]::IsPathRooted($path)) { throw 'INVALID_PATH' }
    $full = [IO.Path]::GetFullPath($path)
    $root = [IO.Path]::GetPathRoot($full)
    $volumes = Get-Records 'Win32_Volume' ''
    $match = $null
    foreach ($volume in $volumes) {
        $name = [string]$volume.Name
        if (-not $name) { continue }
        if ($root -and $name.TrimEnd('\') -eq $root.TrimEnd('\')) { $match = $volume; break }
    }
    if ($null -eq $match) {
        $best = 0
        foreach ($volume in $volumes) {
            $name = [string]$volume.Name
            if (-not $name) { continue }
            if ($full.StartsWith($name, [StringComparison]::OrdinalIgnoreCase) -and $name.Length -gt $best) {
                $match = $volume
                $best = $name.Length
            }
        }
    }
    if ($null -eq $match) { return @{ volume = ''; serial = ''; root = $root } }
    return @{ volume = [string]$match.DeviceID; serial = [string]$match.SerialNumber; root = $root }
}

# Directories that a whole-computer scan must never descend into. System folders come from the
# shell/known folder API plus the system root environment value; the per-volume reserved areas
# are derived from every local volume reported by the OS, so no drive letter is assumed.
function Get-ExcludedDirectories() {
    $seen = @{}
    $list = New-Object System.Collections.ArrayList

    # $allowUnverified is used for hidden system areas that current privileges cannot stat
    # (the recycle bin and System Volume Information). Those exist on every used volume, so
    # they are listed whenever the volume root itself exists.
    function Add-Excluded([string]$candidate, [bool]$allowUnverified) {
        if (-not $candidate) { return }
        $value = $candidate.TrimEnd('\')
        if (-not $value) { return }
        if ($value -match '^[A-Za-z]:$') { $value = $value + '\' }
        $key = $value.ToLowerInvariant()
        if ($seen.ContainsKey($key)) { return }
        if (-not [IO.Directory]::Exists($value)) {
            if (-not $allowUnverified) { return }
            $volumeRoot = [IO.Path]::GetPathRoot($value)
            if (-not $volumeRoot -or -not [IO.Directory]::Exists($volumeRoot)) { return }
        }
        $seen[$key] = $true
        [void]$list.Add($value)
    }

    $systemRoot = $env:SystemRoot
    if (-not $systemRoot -and $modern) { $systemRoot = [Environment]::GetFolderPath('Windows') }
    Add-Excluded $systemRoot $false
    if ($systemRoot) {
        Add-Excluded ($systemRoot + '\System32') $false
        Add-Excluded ($systemRoot + '\SysWOW64') $false
    }
    Add-Excluded ([Environment]::GetFolderPath('System')) $false
    Add-Excluded ([Environment]::GetFolderPath('ProgramFiles')) $false
    $programFilesX86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
    if (-not $programFilesX86 -and $modern) { $programFilesX86 = [Environment]::GetFolderPath('ProgramFilesX86') }
    Add-Excluded $programFilesX86 $false
    Add-Excluded ([Environment]::GetFolderPath('CommonApplicationData')) $false

    foreach ($disk in (Get-Records 'Win32_LogicalDisk' '')) {
        if ([int]$disk.DriveType -ne 3) { continue }
        $root = Format-Root ([string]$disk.DeviceID)
        if (-not $root) { continue }
        Add-Excluded ($root + '$Recycle.Bin') $true
        Add-Excluded ($root + 'System Volume Information') $true
        Add-Excluded ($root + 'Recovery') $true
        Add-Excluded ($root + 'Windows') $false
        Add-Excluded ($root + 'Program Files') $false
        Add-Excluded ($root + 'Program Files (x86)') $false
        Add-Excluded ($root + 'ProgramData') $false
    }

    return $list.ToArray()
}

try {
    $request = Read-Json $RequestJson
    if ($request.action -eq 'drives') {
        Write-Json @{ ok = $true; data = @{ drives = @(Get-DriveList) } }
    } elseif ($request.action -eq 'volume') {
        Write-Json @{ ok = $true; data = (Get-VolumeIdentity ([string]$request.path)) }
    } elseif ($request.action -eq 'excluded') {
        Write-Json @{ ok = $true; data = @{ directories = @(Get-ExcludedDirectories) } }
    } else {
        throw 'INVALID_REQUEST'
    }
} catch {
    $cause = $_.Exception
    while ($null -ne $cause.InnerException) { $cause = $cause.InnerException }
    $message = $cause.Message
    if ($cause -is [UnauthorizedAccessException] -or $cause -is [System.Security.SecurityException]) {
        $message = 'ACCESS_DENIED'
    }
    Write-Json @{ ok = $false; error = $message }
}

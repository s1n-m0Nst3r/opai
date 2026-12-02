param([string]$RequestJson)

# Restart Manager (rstrtmgr.dll) queries the processes that hold handles on a file, and a
# conservative close: ask the window to close, wait, verify pid + creation time, then kill.
# The P/Invoke surface is compiled on demand so the app keeps zero native dependencies.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding
$invariant = [Globalization.CultureInfo]::InvariantCulture
$modern = $PSVersionTable.PSVersion.Major -ge 3
$legacyJson = $null
if (-not $modern) {
    [void][Reflection.Assembly]::LoadWithPartialName('System.Web.Extensions')
    $legacyJson = New-Object System.Web.Script.Serialization.JavaScriptSerializer
    $legacyJson.MaxJsonLength = 4194304
}

function Read-Json([string]$data) {
    if ($null -ne $legacyJson) { return $legacyJson.DeserializeObject($data) }
    return (ConvertFrom-Json -InputObject $data)
}

function Write-Json($data) {
    if ($null -ne $legacyJson) { [Console]::Write($legacyJson.Serialize($data)); return }
    [Console]::Write((ConvertTo-Json -InputObject $data -Depth 8 -Compress))
}

$restartManagerSource = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public class OpaiLockRow
{
    public int Pid;
    public long StartTicks;
    public string AppName;
    public string File;
    public string Error;
}

public static class OpaiRestartManager
{
    private const int SessionKeyLength = 32;
    private const int MaxAppName = 255;
    private const int MaxServiceName = 63;
    private const int ErrorMoreData = 234;

    [StructLayout(LayoutKind.Sequential)]
    private struct FileTime
    {
        public uint Low;
        public uint High;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct UniqueProcess
    {
        public int ProcessId;
        public FileTime StartTime;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct ProcessInfo
    {
        public UniqueProcess Process;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = MaxAppName + 1)]
        public string AppName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = MaxServiceName + 1)]
        public string ServiceName;
        public int ApplicationType;
        public uint AppStatus;
        public uint SessionId;
        [MarshalAs(UnmanagedType.Bool)]
        public bool Restartable;
    }

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmStartSession(out uint handle, int flags, StringBuilder key);

    [DllImport("rstrtmgr.dll")]
    private static extern int RmEndSession(uint handle);

    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)]
    private static extern int RmRegisterResources(
        uint handle,
        uint fileCount,
        string[] files,
        uint applicationCount,
        UniqueProcess[] applications,
        uint serviceCount,
        string[] services);

    [DllImport("rstrtmgr.dll")]
    private static extern int RmGetList(
        uint handle,
        out uint needed,
        ref uint count,
        [In, Out] ProcessInfo[] info,
        ref uint reasons);

    public static OpaiLockRow[] Query(string[] files)
    {
        List<OpaiLockRow> rows = new List<OpaiLockRow>();
        if (files == null) { return rows.ToArray(); }
        for (int index = 0; index < files.Length; index++)
        {
            string file = files[index];
            uint handle = 0;
            StringBuilder key = new StringBuilder(SessionKeyLength + 1);
            int status = RmStartSession(out handle, 0, key);
            if (status != 0)
            {
                rows.Add(Failure(file, "RM_START_" + status));
                continue;
            }
            try
            {
                status = RmRegisterResources(handle, 1, new string[] { file }, 0, null, 0, null);
                if (status != 0)
                {
                    rows.Add(Failure(file, "RM_REGISTER_" + status));
                    continue;
                }
                uint needed = 0;
                uint count = 0;
                uint reasons = 0;
                status = RmGetList(handle, out needed, ref count, null, ref reasons);
                if (status != 0 && status != ErrorMoreData)
                {
                    rows.Add(Failure(file, "RM_LIST_" + status));
                    continue;
                }
                if (needed == 0) { continue; }
                ProcessInfo[] apps = new ProcessInfo[needed];
                count = needed;
                status = RmGetList(handle, out needed, ref count, apps, ref reasons);
                if (status != 0)
                {
                    rows.Add(Failure(file, "RM_LIST_" + status));
                    continue;
                }
                for (int app = 0; app < count; app++)
                {
                    OpaiLockRow row = new OpaiLockRow();
                    row.Pid = apps[app].Process.ProcessId;
                    row.StartTicks = ((long)apps[app].Process.StartTime.High << 32) | (long)apps[app].Process.StartTime.Low;
                    row.AppName = apps[app].AppName == null ? "" : apps[app].AppName;
                    row.File = file;
                    row.Error = "";
                    rows.Add(row);
                }
            }
            finally
            {
                RmEndSession(handle);
            }
        }
        return rows.ToArray();
    }

    private static OpaiLockRow Failure(string file, string code)
    {
        OpaiLockRow row = new OpaiLockRow();
        row.Pid = 0;
        row.StartTicks = 0;
        row.AppName = "";
        row.File = file;
        row.Error = code;
        return row;
    }
}
'@

# Timestamps are exchanged as 'yyyy-MM-ddTHH:mm:ss.fffZ' so TypeScript can compare strings.
function Format-StartTime($process) {
    try { return $process.StartTime.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $invariant) }
    catch { return '' }
}

function Format-Ticks([long]$ticks) {
    if ($ticks -le 0) { return '' }
    try { return [DateTime]::FromFileTimeUtc($ticks).ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $invariant) }
    catch { return '' }
}

function Normalize-Time([string]$value) {
    if (-not $value) { return '' }
    try {
        $parsed = [DateTime]::Parse($value, $invariant, [Globalization.DateTimeStyles]::RoundtripKind)
        return $parsed.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ', $invariant)
    } catch {
        return ''
    }
}

# Process.SessionId and StartTime are inaccessible for protected processes; the Restart Manager
# start time is used as the fallback so callers can still see which process holds the handle.
function Get-ProcessDetails([int]$processId) {
    $details = @{ name = ''; startedAt = ''; sessionId = -1 }
    $process = $null
    try {
        $process = [Diagnostics.Process]::GetProcessById($processId)
        $details.name = [string]$process.ProcessName
        try { $details.sessionId = [int]$process.SessionId } catch { $details.sessionId = -1 }
        $details.startedAt = (Format-StartTime $process)
    } catch {
        $details.name = ''
    } finally {
        if ($null -ne $process) { $process.Dispose() }
    }
    return $details
}

function Get-Locks([string[]]$files) {
    Add-Type -TypeDefinition $restartManagerSource -ErrorAction Stop
    $cache = @{}
    $rows = New-Object System.Collections.ArrayList
    $locks = [OpaiRestartManager]::Query($files)
    foreach ($lock in $locks) {
        $record = @{
            pid = 0
            name = ''
            startedAt = ''
            sessionId = -1
            file = [string]$lock.File
            appName = [string]$lock.AppName
            error = ''
        }
        if ($lock.Error) {
            $record.error = [string]$lock.Error
            [void]$rows.Add($record)
            continue
        }
        $processId = [int]$lock.Pid
        if ($processId -le 0) { continue }
        $record.pid = $processId
        if (-not $cache.ContainsKey($processId)) {
            $details = Get-ProcessDetails $processId
            if (-not $details.startedAt) { $details.startedAt = (Format-Ticks ([long]$lock.StartTicks)) }
            if (-not $details.name) { $details.name = [string]$lock.AppName }
            $cache[$processId] = $details
        }
        $known = $cache[$processId]
        $record.name = [string]$known.name
        $record.startedAt = [string]$known.startedAt
        $record.sessionId = [int]$known.sessionId
        [void]$rows.Add($record)
    }
    return $rows.ToArray()
}

function Close-Target([int]$processId, [string]$expectedStartedAt) {
    if ($processId -le 4) { throw 'REFUSED_SYSTEM_PROCESS' }
    $expected = Normalize-Time $expectedStartedAt
    if (-not $expected) { throw 'INVALID_START_TIME' }

    $target = $null
    try { $target = [Diagnostics.Process]::GetProcessById($processId) } catch { $target = $null }
    if ($null -eq $target) { return @{ closed = $true; killed = $false; error = '' } }

    try {
        $before = Format-StartTime $target
        if (-not $before -or $before -ne $expected) {
            return @{ closed = $false; killed = $false; error = '目标进程的启动时间与预期不一致，未结束进程。' }
        }
        # Ask the window to close first; a process without a main window cannot be asked, so
        # the (bounded) wait is skipped and the verified forced stop follows immediately.
        $requested = $false
        try { $requested = [bool]$target.CloseMainWindow() } catch { $requested = $false }
        if ($requested) {
            $deadline = [DateTime]::UtcNow.AddSeconds(5)
            while ([DateTime]::UtcNow -lt $deadline) {
                Start-Sleep -Milliseconds 200
                $target.Refresh()
                if ($target.HasExited) { break }
            }
        }
        $target.Refresh()
        if ($target.HasExited) { return @{ closed = $true; killed = $false; error = '' } }
    } finally {
        $target.Dispose()
    }

    # The process may have exited and its pid been reused: re-read the creation time before
    # anything destructive, and refuse when it no longer matches.
    $probe = $null
    try { $probe = [Diagnostics.Process]::GetProcessById($processId) } catch { $probe = $null }
    if ($null -eq $probe) { return @{ closed = $true; killed = $false; error = '' } }
    $after = Format-StartTime $probe
    $probe.Dispose()
    if (-not $after -or $after -ne $expected) {
        return @{ closed = $false; killed = $false; error = '目标进程的启动时间已变化，未结束进程。' }
    }

    try {
        Stop-Process -Id $processId -Force -ErrorAction Stop
    } catch {
        return @{ closed = $false; killed = $false; error = '无法结束该进程，可能缺少权限。' }
    }

    $deadline = [DateTime]::UtcNow.AddSeconds(3)
    while ([DateTime]::UtcNow -lt $deadline) {
        $alive = $null
        try { $alive = [Diagnostics.Process]::GetProcessById($processId) } catch { $alive = $null }
        if ($null -eq $alive) { return @{ closed = $true; killed = $true; error = '' } }
        $alive.Dispose()
        Start-Sleep -Milliseconds 200
    }
    return @{ closed = $true; killed = $true; error = '' }
}

try {
    $request = Read-Json $RequestJson
    if ($request.action -eq 'locks') {
        $files = @($request.files)
        if ($files.Count -eq 0) {
            Write-Json @{ ok = $true; data = @{ rows = @() } }
        } else {
            Write-Json @{ ok = $true; data = @{ rows = @(Get-Locks $files) } }
        }
    } elseif ($request.action -eq 'close') {
        $result = Close-Target ([int]$request.pid) ([string]$request.expectedStartedAt)
        Write-Json @{ ok = $true; data = $result }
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

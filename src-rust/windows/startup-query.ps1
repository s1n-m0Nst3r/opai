param([string]$RequestJson)

# Syntax and framework calls on the normal path work with inbox PowerShell 2 / CLR 2.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding
$modern = [Environment]::OSVersion.Version -ge (New-Object Version(6, 2))
$native64 = [IntPtr]::Size -eq 8
$os64 = $native64 -or [bool]$env:PROCESSOR_ARCHITEW6432
$registryViewSupported = $null -ne ([Microsoft.Win32.RegistryKey].GetMethods() | Where-Object { $_.Name -eq 'OpenBaseKey' } | Select-Object -First 1)
$base = 'SOFTWARE\Microsoft\Windows\CurrentVersion'
$entries = New-Object System.Collections.ArrayList
$warnings = New-Object System.Collections.ArrayList
$incomplete = New-Object System.Collections.ArrayList
$taskSignatures = @{}
$taskSignatureTime = New-Object Diagnostics.Stopwatch
$taskAliasedDrives = @{}
$script:taskDriveMappingsKnown = $null
$startupFileInfo = @{}
$startupFileInfoTime = New-Object Diagnostics.Stopwatch
$script:startupFileInfoReads = 0
$legacyJson = $null
if ($PSVersionTable.PSVersion.Major -lt 3) {
    [void][Reflection.Assembly]::LoadWithPartialName('System.Web.Extensions')
    $legacyJson = New-Object System.Web.Script.Serialization.JavaScriptSerializer
    $legacyJson.MaxJsonLength = 16777216
}

function Read-Json([string]$data) {
    if ($null -ne $legacyJson) { return $legacyJson.DeserializeObject($data) }
    return (ConvertFrom-Json -InputObject $data)
}

function Write-Json($data) {
    if ($null -ne $legacyJson) { [Console]::Write($legacyJson.Serialize($data)); return }
    [Console]::Write((ConvertTo-Json -InputObject $data -Depth 12 -Compress))
}

function Warn([string]$message) {
    # A protected task folder can contain thousands of items. Bound diagnostic output.
    if ($warnings.Count -lt 50 -and -not $warnings.Contains($message)) { [void]$warnings.Add($message) }
}

function Mark-Incomplete([string]$source) {
    if (-not $incomplete.Contains($source)) { [void]$incomplete.Add($source) }
}

function Open-Base([string]$scope, [string]$view) {
    if ($scope -eq 'user') {
        if ($view -ne 'default') { throw 'INVALID_REFERENCE' }
        return [Microsoft.Win32.Registry]::CurrentUser
    }
    if ($scope -ne 'machine') { throw 'INVALID_REFERENCE' }
    if (-not $os64 -and $view -eq 'default') { return [Microsoft.Win32.Registry]::LocalMachine }
    if ($view -ne '32' -and $view -ne '64') { throw 'INVALID_REFERENCE' }
    if (-not $os64) { throw 'INVALID_REFERENCE' }
    if ($registryViewSupported) {
        # Resolve the enum only here; it does not exist in CLR 2.
        $enumType = 'Microsoft.Win32.RegistryView' -as [type]
        $registryView = [Enum]::Parse($enumType, ('Registry' + $view))
        return [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, $registryView)
    }
    if (($view -eq '64') -ne $native64) { throw 'REGISTRY_VIEW_UNAVAILABLE' }
    return [Microsoft.Win32.Registry]::LocalMachine
}

function Close-Base($key) {
    # Registry.CurrentUser / LocalMachine are shared roots when OpenBaseKey isn't used.
    if ($null -ne $key -and -not [object]::ReferenceEquals($key, [Microsoft.Win32.Registry]::CurrentUser) -and -not [object]::ReferenceEquals($key, [Microsoft.Win32.Registry]::LocalMachine)) { $key.Close() }
}

function Read-Value($key, [string]$name) {
    if ($null -eq $key) { return $null }
    $sentinel = New-Object Object
    $raw = $key.GetValue($name, $sentinel, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    if ([object]::ReferenceEquals($raw, $sentinel)) { return $null }
    $kind = $key.GetValueKind($name).ToString()
    if ($kind -eq 'Binary' -or $raw -is [byte[]]) { $value = [Convert]::ToBase64String($raw) }
    elseif ($raw -is [string[]]) { $value = [string]::Join("`n", $raw) }
    else { $value = [string]$raw }
    return @{ kind = $kind; value = $value }
}

function Confirm-Value($current, $expected) {
    if ($null -eq $current -and $null -eq $expected) { return }
    if ($null -eq $current -or $null -eq $expected -or $current.kind -cne [string]$expected.kind -or -not [string]::Equals($current.value, [string]$expected.value, [StringComparison]::Ordinal)) { throw 'CONFLICT' }
}

function Registry-Path($ref, [bool]$approval) {
    if ($ref.scope -ne 'user' -and $ref.scope -ne 'machine') { throw 'INVALID_REFERENCE' }
    if ([string]::IsNullOrEmpty($ref.name) -or $ref.name.Length -gt 16383 -or $ref.name.IndexOf([char]0) -ge 0) { throw 'INVALID_REFERENCE' }
    if ($ref.scope -eq 'user' -or -not $os64) {
        if ($ref.view -ne 'default') { throw 'INVALID_REFERENCE' }
    } elseif ($ref.view -ne '32' -and $ref.view -ne '64') { throw 'INVALID_REFERENCE' }
    if (-not $approval) { return "$base\Run" }
    if ($ref.source -eq 'folder') {
        if (($os64 -and $ref.scope -eq 'machine' -and $ref.view -ne '64') -or $ref.name -eq '.' -or $ref.name -eq '..' -or [IO.Path]::GetFileName($ref.name) -cne $ref.name) { throw 'INVALID_REFERENCE' }
        return "$base\Explorer\StartupApproved\StartupFolder"
    }
    if ($ref.source -ne 'run') { throw 'INVALID_REFERENCE' }
    if ($ref.scope -eq 'machine' -and $ref.view -eq '32') { return "$base\Explorer\StartupApproved\Run32" }
    return "$base\Explorer\StartupApproved\Run"
}

function Approval-View($ref) {
    if ($ref.scope -eq 'machine' -and $os64) { return '64' }
    return 'default'
}

function Approval-For($ref) {
    if (-not $modern) { return $null }
    if ([string]::IsNullOrEmpty($ref.name)) { return $null }
    $result = @{ ref = $ref; readable = $false; value = $null }
    $root = $null
    $key = $null
    try {
        $path = Registry-Path $ref $true
        $root = Open-Base $ref.scope (Approval-View $ref)
        $key = $root.OpenSubKey($path, $false)
        $result.value = Read-Value $key $ref.name
        $result.readable = $true
    } catch {
        Warn ("无法读取 {0} 启动项的系统启停状态。" -f $ref.scope)
    } finally {
        if ($null -ne $key) { $key.Close() }
        Close-Base $root
    }
    return $result
}

function Target-FromCommand([string]$command, [bool]$resolveRegistryExecutable = $false) {
    $command = [Environment]::ExpandEnvironmentVariables($command.Trim())
    $target = $null
    if ($command -match '^"([^\"]+)"') { $target = $matches[1] }
    elseif ($command -match '^(\S+)') {
        $token = $matches[1]
        if ($token -match '\.[^\\/\s.]+$') { $target = $token }
        if ($resolveRegistryExecutable -and $token.Length -lt $command.Length -and $command -match '^[A-Za-z]:\\') {
            # The first token can be only the beginning of an unquoted executable path.
            $executable = Registry-UnquotedExecutable $command
            if ($executable) { $target = $executable }
            elseif ($target -and $command.Substring($token.Length) -match '^[^/:*?"<>|%\x00-\x1F]+\.exe(?=\s|$)') {
                # A dot inside a longer path does not establish the first token as a file.
                $target = Task-Executable $target -requireExe $false
            }
        }
    }
    if ($target -and $target -match '^(?:[A-Za-z]:[\\/]|\\\\)') { return $target }
    return $null
}

function Registry-UnquotedExecutable([string]$command) {
    # A Run value can contain an unquoted executable with spaces, with or without arguments.
    # Only use an exact existing local .exe prefix; do not search PATH or launch the command.
    if ($command.Length -gt 32767) { return $null }
    $ends = [regex]::Matches($command, '(?i)\.exe(?=\s|$)')
    if ($ends.Count -gt 16) { return $null }
    foreach ($ending in $ends) {
        $candidate = $command.Substring(0, $ending.Index + $ending.Length)
        $local = Task-Executable $candidate
        if (-not $local) { continue }
        $boundaries = [regex]::Matches($candidate, '\s+')
        if ($boundaries.Count -gt 32) { return $null }
        foreach ($boundary in $boundaries) {
            # CreateProcess may choose an earlier whitespace prefix (e.g. C:\Program.exe).
            # Its parent directories are a subset of the already validated candidate path.
            $prefix = $candidate.Substring(0, $boundary.Index)
            if (-not [IO.Path]::GetExtension($prefix)) { $prefix += '.exe' }
            try {
                [void][IO.File]::GetAttributes($prefix)
                return $null
            } catch {
                $cause = $_.Exception
                while ($null -ne $cause.InnerException) { $cause = $cause.InnerException }
                # Access errors and reparse-point leaves cannot establish an absent prefix.
                if ($cause -isnot [IO.FileNotFoundException] -and $cause -isnot [IO.DirectoryNotFoundException]) { return $null }
            }
        }
        return $local
    }
    return $null
}

function Scan-Run([string]$scope, [string]$view, [string]$keyName) {
    $root = $null
    $key = $null
    if ($scope -eq 'user') { $location = "HKCU\$base\$keyName" }
    elseif ($view -eq '32') { $location = 'HKLM\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\' + $keyName }
    else { $location = "HKLM\$base\$keyName" }
    try {
        $root = Open-Base $scope $view
        $key = $root.OpenSubKey("$base\$keyName", $false)
        if ($null -eq $key) { return }
        foreach ($valueName in $key.GetValueNames()) {
            try {
                $raw = Read-Value $key $valueName
                if ($null -eq $raw) { continue }
                $displayName = $valueName
                if ([string]::IsNullOrEmpty($displayName)) { $displayName = '(默认值)' }
                $item = @{ name = $displayName; source = 'run'; scope = $scope; command = $raw.value; location = $location; targetPath = $null; trigger = '登录'; status = 'unknown'; run = $null; approval = $null; file = $null }
                if ($raw.kind -eq 'String' -or $raw.kind -eq 'ExpandString') {
                    $item.targetPath = Target-FromCommand $raw.value $true
                    if ($raw.value.Trim()) { $item.status = 'enabled' }
                    if ($keyName -eq 'Run' -and $valueName) {
                        $item.run = @{ scope = $scope; view = $view; name = $valueName; value = $raw }
                        $item.approval = Approval-For @{ source = 'run'; scope = $scope; view = $view; name = $valueName }
                    }
                }
                if ($keyName -eq 'RunOnce') {
                    $item.source = 'runOnce'
                    $item.trigger = '下次登录（一次）'
                    if ($scope -eq 'machine') { $item.trigger = '重启后管理员登录（一次）' }
                }
                Enrich-StartupItem $item
                [void]$entries.Add($item)
            } catch {
                if ($keyName -eq 'Run') { Mark-Incomplete ("{0}:{1}:run" -f $scope, $view) }
                Warn ("未能读取 {0} 中的部分启动项。" -f $location)
            }
        }
    } catch {
        if ($keyName -eq 'Run') { Mark-Incomplete ("{0}:{1}:run" -f $scope, $view) }
        Warn ("无法读取注册表位置：{0}。" -f $location)
    }
    finally {
        if ($null -ne $key) { $key.Close() }
        Close-Base $root
    }
}

function Find-StartupFolder($shell, [string]$scope) {
    if ($scope -eq 'user') { $shellName = 'Startup'; $enumName = 'Startup' }
    else { $shellName = 'AllUsersStartup'; $enumName = 'CommonStartup' }
    if ($null -ne $shell) {
        try { $path = [string]$shell.SpecialFolders.Item($shellName); if ($path) { return $path } } catch { }
    }
    try {
        $special = [Enum]::Parse([Environment+SpecialFolder], $enumName)
        $path = [Environment]::GetFolderPath($special)
        if ($path) { return $path }
    } catch { }
    Warn ("无法定位 {0} 的启动文件夹。" -f $scope)
    return $null
}

function Scan-StartupFolder($shell, [string]$scope, [string]$directory) {
    if (-not $directory) { Mark-Incomplete ("{0}:folder" -f $scope); return }
    $view = 'default'
    if ($scope -eq 'machine' -and $os64) { $view = '64' }
    try { $paths = [IO.Directory]::GetFiles($directory) }
    catch {
        $cause = $_.Exception
        while ($null -ne $cause.InnerException) { $cause = $cause.InnerException }
        if ($cause -isnot [IO.DirectoryNotFoundException]) {
            Mark-Incomplete ("{0}:folder" -f $scope)
            Warn ("无法读取启动文件夹：{0}。" -f $directory)
        }
        return
    }
    foreach ($path in $paths) {
        $name = [IO.Path]::GetFileName($path)
        if ($name -eq 'desktop.ini') { continue }
        $target = $path
        $command = '"' + $path + '"'
        if ([IO.Path]::GetExtension($name) -eq '.lnk') {
            $target = $null
            if ($null -ne $shell) {
                try {
                    # Load metadata from an existing shortcut. Never invoke it or call Save().
                    $shortcut = $shell.CreateShortcut($path)
                    $resolved = [string]$shortcut.TargetPath
                    if ($resolved) {
                        $command = ('"' + $resolved + '" ' + [string]$shortcut.Arguments).TrimEnd()
                        $target = Target-FromCommand $command
                    }
                } catch { Warn ("无法解析启动文件夹中的部分快捷方式：{0}。" -f $directory) }
            }
        }
        $item = @{ name = $name; source = 'folder'; scope = $scope; command = $command; location = $path; targetPath = $target; trigger = '登录'; status = 'enabled'; run = $null; approval = (Approval-For @{ source = 'folder'; scope = $scope; view = $view; name = $name }); file = @{ directory = $directory; path = $path } }
        Enrich-StartupItem $item
        [void]$entries.Add($item)
    }
}

function Is-MicrosoftTaskText([string]$value) {
    return $value -match '(?i)microsoft|windows|微软'
}

function Task-PathIsValid([string]$path) {
    # COM task identities are rooted Scheduler paths, not file system paths.
    if ($path.Length -gt 4096 -or -not $path.StartsWith('\') -or $path.Length -lt 2 -or $path -match '[/:*?"<>|\x00-\x1F]') { return $false }
    foreach ($part in $path.Substring(1).Split([char]'\')) {
        if (-not $part -or $part -eq '.' -or $part -eq '..') { return $false }
    }
    return $true
}

function Under-Directory([string]$path, [string]$directory) {
    if (-not $directory) { return $false }
    $prefix = $directory.TrimEnd([char]'\') + '\'
    return $path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
}

function Task-DriveIsAliased([string]$root) {
    if ($null -eq $script:taskDriveMappingsKnown) {
        $script:taskDriveMappingsKnown = $false
        try {
            # A SUBST drive looks fixed to DriveInfo but aliases an arbitrary directory.
            # Invoking the native utility without arguments only lists its mappings.
            $subst = [IO.Path]::Combine([Environment]::SystemDirectory, 'subst.exe')
            $mappings = & $subst
            if ($LASTEXITCODE -eq 0) {
                $script:taskDriveMappingsKnown = $true
                foreach ($mapping in $mappings) {
                    if (-not ([string]$mapping).Trim()) { continue }
                    if ($mapping -notmatch '^\s*([A-Za-z]):\\:\s*=>') {
                        $script:taskDriveMappingsKnown = $false
                        break
                    }
                    $taskAliasedDrives[$matches[1]] = $true
                }
            }
        } catch { }
    }
    return (-not $script:taskDriveMappingsKnown -or $taskAliasedDrives.ContainsKey($root.Substring(0, 1)))
}

function Task-Executable([string]$path, [bool]$requireExe = $true) {
    if ($path -match '^"([^"]+)"$') { $path = $matches[1] }
    # Reject UNC, shell/packaged-app aliases, relative paths, unresolved variables, ADS,
    # short-name aliases, dot/space normalization and other ambiguous DOS names.
    if ($path -notmatch '^[A-Za-z]:\\' -or $path.Substring(2) -match '[/:*?"<>|%\x00-\x1F]' -or $path -match '~[0-9]+(?:[.\\]|$)|[. ](?:\\|$)') { return $null }
    if ($requireExe -and [IO.Path]::GetExtension($path) -ine '.exe') { return $null }
    try {
        if (-not [string]::Equals([IO.Path]::GetFullPath($path), $path, [StringComparison]::OrdinalIgnoreCase)) { return $null }
        $root = [IO.Path]::GetPathRoot($path)
        $drive = New-Object IO.DriveInfo($root)
        if ($drive.DriveType -ne [IO.DriveType]::Fixed -or (Task-DriveIsAliased $root)) { return $null }
        $cursor = $root
        foreach ($part in $path.Substring($root.Length).Split([char]'\')) {
            if (-not $part) { return $null }
            $cursor = [IO.Path]::Combine($cursor, $part)
            $attributes = [IO.File]::GetAttributes($cursor)
            if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return $null }
            if ($cursor -eq $path -and ($attributes -band [IO.FileAttributes]::Directory) -ne 0) { return $null }
        }
        return $path
    } catch { return $null }
}

function Enrich-StartupItem($item) {
    # Optional presentation metadata never replaces the original registry/file identity.
    # Reuse the strict local executable checks; no network paths, aliases or reparse points.
    $path = [string]$item.targetPath
    if (-not $path) { return }
    if ($startupFileInfo.ContainsKey($path)) { $info = $startupFileInfo[$path] }
    else {
        if ($script:startupFileInfoReads -ge 64 -or $startupFileInfoTime.ElapsedMilliseconds -ge 1500) { return }
        $script:startupFileInfoReads++
        $info = $null
        $startupFileInfoTime.Start()
        try {
            $executable = Task-Executable $path
            if ($executable) {
                $metadata = [Diagnostics.FileVersionInfo]::GetVersionInfo($executable)
                $displayName = ([string]$metadata.ProductName).Trim()
                $description = ([string]$metadata.FileDescription).Trim()
                if (-not $displayName) { $displayName = $description }
                $info = @{ displayName = $null; description = $null }
                if ($displayName) { $info.displayName = $displayName.Substring(0, [Math]::Min(256, $displayName.Length)) }
                if ($description) { $info.description = $description.Substring(0, [Math]::Min(2048, $description.Length)) }
            }
        } catch { }
        finally { $startupFileInfoTime.Stop() }
        $startupFileInfo[$path] = $info
    }
    if ($null -ne $info) {
        $item.displayName = $info.displayName
        $item.description = $info.description
    }
}

function Service-Identifier([string]$name) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $hash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes(('startup-service' + [char]0 + $name.ToLowerInvariant())))
        return [BitConverter]::ToString($hash).Replace('-', '').ToLowerInvariant()
    } finally { $sha.Clear() }
}

function Service-DelayedAutomatic($service, [string]$name) {
    # The WMI property was added in Windows 10. Missing is different from false.
    try {
        $property = $service.PSObject.Properties['DelayedAutoStart']
        if ($null -ne $property -and $property.Value -is [bool]) { return [bool]$property.Value }
    } catch { }
    if (-not $name -or $name.Length -gt 256 -or $name -match '[\\/\x00-\x1F]') {
        Warn '部分服务的延迟启动类型无法确认。'
        return $null
    }
    $key = $null
    try {
        # SYSTEM is shared between WOW64 registry views. OpenSubKey(false) is read-only.
        $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey(('SYSTEM\CurrentControlSet\Services\' + $name), $false)
        if ($null -eq $key) { throw 'SERVICE_NOT_FOUND' }
        $sentinel = New-Object Object
        $value = $key.GetValue('DelayedAutoStart', $sentinel, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ([object]::ReferenceEquals($value, $sentinel)) {
            # Per-user instances (Windows 10+) can inherit a delayed flag from a template.
            # A missing instance value cannot establish that the inherited flag is false.
            $serviceType = $key.GetValue('Type', 0, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            if (([int]$serviceType -band 128) -ne 0) { throw 'INHERITED_DELAYED_AUTO_START' }
            return $false
        }
        if ($key.GetValueKind('DelayedAutoStart') -ne [Microsoft.Win32.RegistryValueKind]::DWord) { throw 'INVALID_DELAYED_AUTO_START' }
        if ([int]$value -eq 0) { return $false }
        if ([int]$value -eq 1) { return $true }
        throw 'INVALID_DELAYED_AUTO_START'
    } catch {
        Warn '部分服务的延迟启动类型无法确认。'
        return $null
    } finally {
        if ($null -ne $key) { $key.Close() }
    }
}

function Query-Services {
    # Import only fixed inbox modules. A parent PowerShell 7 process can otherwise leave
    # Windows PowerShell with an incompatible inherited PSModulePath.
    if ($PSVersionTable.PSVersion.Major -ge 3) {
        try {
            $manifest = [IO.Path]::Combine($PSHOME, 'Modules\CimCmdlets\CimCmdlets.psd1')
            if ([IO.File]::Exists($manifest)) { Import-Module -Name $manifest -ErrorAction Stop }
            $cmdlet = Get-Command -Name Get-CimInstance -CommandType Cmdlet -ErrorAction Stop
            return (& $cmdlet -ClassName Win32_Service -Namespace root/cimv2 -OperationTimeoutSec 10 -ErrorAction Stop)
        } catch { }
    }
    try {
        $manifest = [IO.Path]::Combine($PSHOME, 'Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1')
        if ([IO.File]::Exists($manifest)) { Import-Module -Name $manifest -ErrorAction Stop }
        $cmdlet = Get-Command -Name Get-WmiObject -CommandType Cmdlet -ErrorAction Stop
        return (& $cmdlet -Class Win32_Service -Namespace root\cimv2 -ErrorAction Stop)
    } catch {
        throw 'SERVICE_QUERY_FAILED'
    }
}

function Get-ServiceApplicationIcons {
    $installations = @{ roots = @{}; verified = @{} }
    $commonRoots = @(
        $env:SystemRoot, $env:windir, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramW6432,
        $env:CommonProgramFiles, ${env:CommonProgramFiles(x86)}, $env:CommonProgramW6432, $env:ProgramData,
        $env:USERPROFILE, $env:PUBLIC, $env:LOCALAPPDATA, $env:APPDATA
    )
    $locations = @(@{ view = 'default'; path = "$base\Uninstall" })
    if ($os64 -and $registryViewSupported) {
        $locations[0].view = '64'
        $locations += @{ view = '32'; path = "$base\Uninstall" }
    } elseif ($native64) {
        # The service query runs in native PowerShell. CLR 2 has no RegistryView enum.
        $locations += @{ view = 'default'; path = 'SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall' }
    }
    foreach ($location in $locations) {
        $root = $null
        $uninstall = $null
        try {
            if ($location.view -eq 'default') { $root = [Microsoft.Win32.Registry]::LocalMachine }
            else { $root = Open-Base 'machine' $location.view }
            $uninstall = $root.OpenSubKey($location.path, $false)
            if ($null -eq $uninstall) { continue }
            foreach ($name in $uninstall.GetSubKeyNames()) {
                $product = $null
                try {
                    $product = $uninstall.OpenSubKey($name, $false)
                    $locationValue = Read-Value $product 'InstallLocation'
                    if ($null -eq $locationValue -or @('String', 'ExpandString') -notcontains $locationValue.kind) { continue }
                    $directory = [Environment]::ExpandEnvironmentVariables($locationValue.value).Trim()
                    if ($directory -match '^"([^"]+)"$') { $directory = $matches[1] }
                    $directory = $directory.TrimEnd([char]'\')
                    if ($directory -notmatch '^[A-Za-z]:\\.' -or $commonRoots -contains $directory) { continue }
                    if (-not $installations.roots.ContainsKey($directory)) { $installations.roots[$directory] = @{} }

                    $iconValue = Read-Value $product 'DisplayIcon'
                    if ($null -eq $iconValue -or @('String', 'ExpandString') -notcontains $iconValue.kind) { continue }
                    $displayIcon = [Environment]::ExpandEnvironmentVariables($iconValue.value).Trim()
                    # ExtractIconEx reads group zero for an EXE. An explicit different index is not equivalent.
                    if ($displayIcon -notmatch '^(?:"(?<path>[^"]+\.exe)"|(?<path>[^"]+?\.exe))(?:\s*,\s*[+-]?0+)?$') { continue }
                    $icon = $matches['path']
                    if (Under-Directory $icon $directory) { $installations.roots[$directory][$icon] = $icon }
                } catch { }
                finally { if ($null -ne $product) { $product.Close() } }
            }
        } catch { }
        finally {
            if ($null -ne $uninstall) { $uninstall.Close() }
            Close-Base $root
        }
    }
    return $installations
}

function Find-ServiceApplicationIcon([string]$targetPath, $installations) {
    if (-not $targetPath -or (Task-SystemExecutable $targetPath)) { return $null }
    $directory = [IO.Path]::GetDirectoryName($targetPath)
    while ($directory) {
        if ($installations.roots.ContainsKey($directory)) {
            $icons = $installations.roots[$directory]
            # Follow the most specific installed product. An ambiguous root has no fallback owner.
            if ($icons.Count -ne 1) { return $null }
            $icon = @($icons.Values)[0]
            if (-not $installations.verified.ContainsKey($icon)) { $installations.verified[$icon] = Task-Executable $icon }
            return $installations.verified[$icon]
        }
        $directory = [IO.Path]::GetDirectoryName($directory)
    }
    return $null
}

function Get-PackagedServiceIcons($serviceEntries) {
    $icons = @{}
    if (-not $modern -or $PSVersionTable.PSVersion.Major -lt 3) { return $icons }
    $packages = @{}
    try {
        $module = [IO.Path]::Combine($PSHOME, 'Modules\Appx\Appx.psd1')
        if (-not [IO.File]::Exists($module)) { return $icons }
        Import-Module -Name $module -ErrorAction Stop
        foreach ($package in (Appx\Get-AppxPackage -ErrorAction Stop)) {
            $root = ([string]$package.InstallLocation).TrimEnd([char]'\')
            if ($root -match '^[A-Za-z]:\\.' -and $package.PackageFullName) {
                $packages[$root] = [string]$package.PackageFullName
            }
        }
    } catch { return $icons }

    # Load manifests only for installed packages that contain a scanned service executable.
    $servicesByPackage = @{}
    foreach ($entry in $serviceEntries) {
        if (-not $entry.targetPath) { continue }
        $directory = [IO.Path]::GetDirectoryName($entry.targetPath)
        while ($directory) {
            if ($packages.ContainsKey($directory)) {
                if (-not $servicesByPackage.ContainsKey($directory)) { $servicesByPackage[$directory] = @{} }
                $servicesByPackage[$directory][$entry.name] = $entry
                break
            }
            $directory = [IO.Path]::GetDirectoryName($directory)
        }
    }

    foreach ($root in $servicesByPackage.Keys) {
        try {
            $manifest = Appx\Get-AppxPackageManifest -Package $packages[$root] -ErrorAction Stop
            $applications = $manifest.SelectNodes("/*[local-name()='Package']/*[local-name()='Applications']/*[local-name()='Application']")
            foreach ($application in $applications) {
                $applicationPath = $application.GetAttribute('Executable').Replace('/', '\')
                if (-not $applicationPath -or [IO.Path]::IsPathRooted($applicationPath)) { continue }
                $extensions = $application.SelectNodes("*[local-name()='Extensions']/*[local-name()='Extension' and @Category='windows.service']")
                if ($extensions.Count -eq 0) { continue }
                $icon = Task-Executable ([IO.Path]::Combine($root, $applicationPath))
                if (-not $icon -or -not (Under-Directory $icon $root)) { continue }
                foreach ($extension in $extensions) {
                    $servicePath = $extension.GetAttribute('Executable').Replace('/', '\')
                    if (-not $servicePath) { $servicePath = $applicationPath }
                    if ([IO.Path]::IsPathRooted($servicePath)) { continue }
                    $absoluteServicePath = [IO.Path]::Combine($root, $servicePath)
                    foreach ($declaration in $extension.SelectNodes("*[local-name()='Service']")) {
                        $service = $servicesByPackage[$root][$declaration.GetAttribute('Name')]
                        if (-not $service -or $service.targetPath -ine $absoluteServicePath) { continue }
                        if ($icons.ContainsKey($service.id) -and $icons[$service.id].path -ine $icon) { $icons[$service.id] = $null }
                        else { $icons[$service.id] = @{ path = $icon; packageRoot = $root } }
                    }
                }
            }
        } catch { }
    }
    return $icons
}

function Get-ServiceIcons($serviceEntries) {
    $icons = @{}
    $packagedIcons = Get-PackagedServiceIcons $serviceEntries
    $installations = Get-ServiceApplicationIcons
    foreach ($entry in $serviceEntries) {
        if (-not $entry.targetPath) { continue }
        $icon = $packagedIcons[$entry.id]
        if (-not $icon) {
            $path = Find-ServiceApplicationIcon $entry.targetPath $installations
            if ($path -and $path -ine $entry.targetPath) { $icon = @{ path = $path } }
        }
        if ($icon) { $icons[$entry.id] = $icon }
    }
    return $icons
}

function Scan-Services {
    # Win32_Service contains application/system services, not Win32_SystemDriver rows.
    $services = @(Query-Services)
    $executables = @{}
    foreach ($service in $services) {
        try {
            $name = [string]$service.Name
            $command = [string]$service.PathName
            $description = $null
            if ($null -ne $service.Description) { $description = [string]$service.Description }
            $startType = 'unknown'
            switch ([string]$service.StartMode) {
                'Auto' {
                    $startType = 'automatic'
                    $delayed = Service-DelayedAutomatic $service $name
                    if ($null -ne $delayed -and $delayed) { $startType = 'delayedAutomatic' }
                }
                'Manual' { $startType = 'manual' }
                'Disabled' { $startType = 'disabled' }
            }
            $state = 'unknown'
            switch ([string]$service.State) {
                'Running' { $state = 'running' }
                'Stopped' { $state = 'stopped' }
                'Paused' { $state = 'paused' }
                'Start Pending' { $state = 'starting' }
                'Stop Pending' { $state = 'stopping' }
                'Pause Pending' { $state = 'pausing' }
                'Continue Pending' { $state = 'resuming' }
            }
            $target = $null
            $candidate = Target-FromCommand $command
            if ($candidate) {
                if (-not $executables.ContainsKey($candidate)) { $executables[$candidate] = Task-Executable $candidate }
                $target = $executables[$candidate]
            }
            [void]$entries.Add(@{ id = (Service-Identifier $name); source = 'service'; name = $name; displayName = [string]$service.DisplayName; description = $description; command = $command; location = ('HKLM\SYSTEM\CurrentControlSet\Services\' + $name); targetPath = $target; startType = $startType; state = $state })
        } catch { Warn '部分 Windows 服务信息未能读取，列表可能不完整。' }
    }
}

function Task-SystemExecutable([string]$path) {
    $windows = $env:SystemRoot
    if (-not $windows) { $windows = $env:windir }
    if (Under-Directory $path $windows) { return $true }
    foreach ($root in @($env:ProgramData, $env:LOCALAPPDATA, $env:APPDATA)) {
        if ($root -and (Under-Directory $path ([IO.Path]::Combine($root, 'Microsoft\Windows')))) { return $true }
    }
    $drive = [IO.Path]::GetPathRoot($path)
    foreach ($leaf in @('Boot', 'EFI', 'Recovery', 'System Volume Information', 'Windows.old', '$WINDOWS.~BT', '$WINDOWS.~WS', '$WinREAgent')) {
        if (Under-Directory $path ([IO.Path]::Combine($drive, $leaf))) { return $true }
    }
    foreach ($root in @($env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramW6432)) {
        if (-not $root) { continue }
        foreach ($leaf in @('WindowsApps', 'Windows Defender', 'Windows NT', 'Windows Mail', 'Microsoft', 'Internet Explorer')) {
            if (Under-Directory $path ([IO.Path]::Combine($root, $leaf))) { return $true }
        }
    }
    return $false
}

function Task-HostExecutable([string]$path) {
    $names = New-Object System.Collections.ArrayList
    [void]$names.Add([IO.Path]::GetFileNameWithoutExtension($path))
    try {
        $metadata = [Diagnostics.FileVersionInfo]::GetVersionInfo($path)
        if ($metadata.OriginalFilename) { [void]$names.Add([IO.Path]::GetFileNameWithoutExtension($metadata.OriginalFilename)) }
        if ($metadata.InternalName) { [void]$names.Add([IO.Path]::GetFileNameWithoutExtension($metadata.InternalName)) }
    } catch { return $true }
    foreach ($name in $names) {
        if ($name -match '^(?:cmd|command|powershell(?:_ise)?|pwsh|wscript|cscript|mshta|rundll32|regsvr32|msiexec|installutil|dotnet|javaw?|jjs|node|deno|bun|python(?:w|[0-9.]*)?|rubyw?|perl|lua(?:jit)?|php|tclsh|wish|bash|sh|zsh|wsl|schtasks|explorer|taskhostw?|svchost|conhost|control|sihost|dllhost|appinstaller|applicationframehost|backgroundtaskhost|forfiles|wmic|reg|cdb|windbg|msbuild)$') { return $true }
    }
    return $false
}

function Task-Signer([string]$path) {
    if ($taskSignatures.ContainsKey($path)) { return $taskSignatures[$path] }
    $remaining = 6500 - $taskSignatureTime.ElapsedMilliseconds
    if ($remaining -lt 200) { return 'timeout' }
    # Put trust verification in a bounded child process. Authenticode may consult a slow
    # trust provider or revocation endpoint; a single check must not discard all task rows.
    # The path travels through stdin, separate from the fixed code.
    $code = @'
$ErrorActionPreference = 'Stop'
try {
    $path = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))
    $manifest = [IO.Path]::Combine($PSHOME, 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1')
    if ([IO.File]::Exists($manifest)) { Import-Module -Name $manifest }
    $cmdlet = Get-Command -Name Get-AuthenticodeSignature -CommandType Cmdlet
    if ($cmdlet.Parameters.ContainsKey('LiteralPath')) { $signature = & $cmdlet -LiteralPath $path }
    else {
        if ($path -match '[\[\]`*?]') { [Console]::Write('unknown'); exit }
        $signature = & $cmdlet -FilePath $path
    }
    if ($signature.Status -ne 'Valid' -or $null -eq $signature.SignerCertificate) { [Console]::Write('unknown'); exit }
    $subject = [string]$signature.SignerCertificate.Subject
    $signer = $signature.SignerCertificate.GetNameInfo([Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false)
    if (-not $subject.Trim() -or -not $signer.Trim()) { [Console]::Write('unknown'); exit }
    if ($subject -match 'microsoft|windows|微软' -or $signer -match 'microsoft|windows|微软') { [Console]::Write('microsoft'); exit }
    [Console]::Write('thirdparty')
} catch { [Console]::Write('unknown') }
'@
    $process = $null
    $state = 'unknown'
    $taskSignatureTime.Start()
    try {
        $start = New-Object Diagnostics.ProcessStartInfo
        $parent = [Diagnostics.Process]::GetCurrentProcess()
        $start.FileName = $parent.MainModule.FileName
        $parent.Dispose()
        $start.Arguments = '-NoLogo -NoProfile -NonInteractive -EncodedCommand ' + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code))
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.RedirectStandardInput = $true
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $start.EnvironmentVariables['PSModulePath'] = [IO.Path]::Combine($PSHOME, 'Modules')
        $process = [Diagnostics.Process]::Start($start)
        $process.StandardInput.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($path)))
        $process.StandardInput.Close()
        if ($process.WaitForExit([int][Math]::Min(2000, $remaining))) {
            $output = $process.StandardOutput.ReadToEnd().Trim()
            if ($output -eq 'thirdparty' -or $output -eq 'microsoft') { $state = $output }
        } else {
            $state = 'timeout'
            try { $process.Kill() } catch { }
        }
    } catch { }
    finally {
        if ($null -ne $process) { $process.Dispose() }
        $taskSignatureTime.Stop()
    }
    $taskSignatures[$path] = $state
    return $state
}

function Task-Fingerprint([string]$xml) {
    if (-not $xml -or $xml.Length -gt 1048576) { throw 'INVALID_TASK_XML' }
    $settings = New-Object Xml.XmlReaderSettings
    # ProhibitDtd also exists on CLR 2. Neither the reader nor the document may resolve URLs.
    $settings.ProhibitDtd = $true
    $settings.XmlResolver = $null
    $settings.IgnoreWhitespace = $true
    $inputReader = New-Object IO.StringReader($xml)
    $reader = $null
    $sha = $null
    try {
        $reader = [Xml.XmlReader]::Create($inputReader, $settings)
        $document = New-Object Xml.XmlDocument
        $document.XmlResolver = $null
        $document.Load($reader)
        if ($document.DocumentElement.LocalName -cne 'Task' -or $document.DocumentElement.NamespaceURI -cne 'http://schemas.microsoft.com/windows/2004/02/mit/task') { throw 'INVALID_TASK_XML' }
        $namespaces = New-Object Xml.XmlNamespaceManager($document.NameTable)
        $namespaces.AddNamespace('t', 'http://schemas.microsoft.com/windows/2004/02/mit/task')
        foreach ($node in $document.SelectNodes('/t:Task/t:Settings/t:Enabled', $namespaces)) { [void]$node.ParentNode.RemoveChild($node) }
        $sha = [Security.Cryptography.SHA256]::Create()
        $hash = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($document.OuterXml))
        return [BitConverter]::ToString($hash).Replace('-', '').ToLowerInvariant()
    } finally {
        if ($null -ne $sha) { $sha.Clear() }
        if ($null -ne $reader) { $reader.Close() }
        $inputReader.Close()
    }
}

function Task-ToggleInfo($task, $definition) {
    $info = @{ path = [string]$task.Path; enabled = [bool]$task.Enabled; fingerprint = ''; reason = $null }
    if (-not (Task-PathIsValid $info.path)) { $info.reason = '计划任务路径无法确认。'; return $info }
    if ((Is-MicrosoftTaskText $info.path) -or (Is-MicrosoftTaskText ([string]$definition.RegistrationInfo.Author)) -or (Is-MicrosoftTaskText ([string]$definition.RegistrationInfo.URI))) {
        $info.reason = 'Microsoft 或 Windows 计划任务仅供查看。'
        return $info
    }
    $active = $false
    $triggers = $definition.Triggers
    for ($i = 1; $i -le $triggers.Count; $i++) {
        $trigger = $triggers.Item($i)
        if ([int]$trigger.Type -ne 8 -and [int]$trigger.Type -ne 9) {
            $info.reason = '此任务还包含其他触发条件，不能单独控制开机或登录启动。'
            return $info
        }
        if ($trigger.Enabled) { $active = $true }
    }
    if (-not $active) { $info.reason = '此任务没有已启用的开机或登录触发条件。'; return $info }
    $actions = $definition.Actions
    if (-not $actions.Count) { $info.reason = '此任务的执行程序无法确认。'; return $info }
    $executables = New-Object System.Collections.ArrayList
    # Do every cheap protective check before invoking the trust provider.
    for ($i = 1; $i -le $actions.Count; $i++) {
        $action = $actions.Item($i)
        if ([int]$action.Type -ne 0) { $info.reason = '此任务包含非程序启动操作，仅供查看。'; return $info }
        $path = Task-Executable ([string]$action.Path)
        if (-not $path) { $info.reason = '无法确认执行目标是本地可执行文件。'; return $info }
        if (Task-SystemExecutable $path) { $info.reason = '此任务执行 Windows 或受保护目录中的程序。'; return $info }
        if (Task-HostExecutable $path) { $info.reason = '此任务使用命令或脚本宿主，无法确认实际启动的程序。'; return $info }
        [void]$executables.Add($path)
    }
    foreach ($path in $executables) {
        $signer = Task-Signer $path
        if ($signer -eq 'microsoft') { $info.reason = '此任务执行 Microsoft 或 Windows 签名的程序。'; return $info }
        if ($signer -eq 'timeout') { $info.reason = '程序签名未能在限定时间内验证。'; return $info }
        if ($signer -ne 'thirdparty') { $info.reason = '未验证到有效的第三方程序签名。'; return $info }
    }
    try { $info.fingerprint = Task-Fingerprint ([string]$task.Xml) }
    catch { $info.reason = '无法验证计划任务定义。' }
    return $info
}

function Scan-Task($task, [string]$currentName, [string]$currentSid) {
    $definition = $task.Definition
    $triggers = $definition.Triggers
    $descriptions = New-Object System.Collections.ArrayList
    $active = $false
    $appliesToAll = $false
    $appliesToCurrent = $false
    $appliesToOther = $false
    for ($i = 1; $i -le $triggers.Count; $i++) {
        $trigger = $triggers.Item($i)
        $kind = [int]$trigger.Type
        if ($kind -ne 8 -and $kind -ne 9) { continue }
        if ($kind -eq 8) { $label = '开机'; $appliesToAll = $true }
        else {
            $label = '登录'
            $user = [string]$trigger.UserId
            if ($user) {
                $label += ('：' + $user)
                if ($user -eq $currentName -or $user -eq $currentSid) { $appliesToCurrent = $true }
                else { $appliesToOther = $true }
            } else { $appliesToAll = $true }
        }
        if ($trigger.Enabled) { $active = $true }
        else { $label += '（已禁用）' }
        if (-not $descriptions.Contains($label)) { [void]$descriptions.Add($label) }
    }
    if (-not $descriptions.Count) { return }
    $scope = 'unknown'
    if ($appliesToAll) { $scope = 'machine' }
    elseif ($appliesToCurrent -and -not $appliesToOther) { $scope = 'user' }
    $status = 'disabled'
    if ($task.Enabled -and $active) { $status = 'enabled' }
    $commands = New-Object System.Collections.ArrayList
    $target = $null
    $actions = $definition.Actions
    for ($i = 1; $i -le $actions.Count; $i++) {
        $action = $actions.Item($i)
        if ([int]$action.Type -eq 0) {
            $path = [string]$action.Path
            if ($path) {
                if ($path.StartsWith('"')) { $command = ($path + ' ' + [string]$action.Arguments).TrimEnd() }
                else { $command = ('"' + $path + '" ' + [string]$action.Arguments).TrimEnd() }
                if ($null -eq $target) { $target = Target-FromCommand $command }
                [void]$commands.Add($command)
            }
        } elseif ([int]$action.Type -eq 5) { [void]$commands.Add(('COM：' + [string]$action.ClassId)) }
        else { [void]$commands.Add(('计划任务操作类型 ' + [int]$action.Type)) }
    }
    try { $taskInfo = Task-ToggleInfo $task $definition }
    catch { $taskInfo = @{ path = [string]$task.Path; enabled = [bool]$task.Enabled; fingerprint = ''; reason = '无法验证计划任务来源。' } }
    [void]$entries.Add(@{ name = [string]$task.Name; source = 'task'; scope = $scope; command = [string]::Join('；', [string[]]$commands.ToArray()); location = [string]$task.Path; targetPath = $target; trigger = [string]::Join('、', [string[]]$descriptions.ToArray()); status = $status; run = $null; approval = $null; file = $null; task = $taskInfo })
}

function Scan-TaskFolder($folder, [int]$depth, [string]$currentName, [string]$currentSid) {
    $path = [string]$folder.Path
    if ($depth -gt 64) { Warn ("计划任务文件夹层级过深：{0}。" -f $path); return }
    try {
        $tasks = $folder.GetTasks(1) # TASK_ENUM_HIDDEN
        for ($i = 1; $i -le $tasks.Count; $i++) {
            try { Scan-Task ($tasks.Item($i)) $currentName $currentSid }
            catch { Warn ("无法读取 {0} 中的部分计划任务。" -f $path) }
        }
    } catch { Warn ("无法读取 {0} 中的计划任务。" -f $path) }
    try {
        $folders = $folder.GetFolders(0)
        for ($i = 1; $i -le $folders.Count; $i++) {
            try { Scan-TaskFolder ($folders.Item($i)) ($depth + 1) $currentName $currentSid }
            catch { Warn ("无法读取 {0} 下的部分计划任务文件夹。" -f $path) }
        }
    } catch { Warn ("无法列出 {0} 下的计划任务文件夹。" -f $path) }
}

function Scan-Tasks {
    try {
        $scheduler = New-Object -ComObject 'Schedule.Service'
        $scheduler.Connect()
        $currentName = ''
        $currentSid = ''
        try {
            $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
            $currentName = $identity.Name
            $currentSid = $identity.User.Value
            $identity.Dispose()
        } catch { }
        Scan-TaskFolder ($scheduler.GetFolder('\')) 0 $currentName $currentSid
    } catch { Warn '无法连接任务计划程序；计划任务未完整读取。' }
}

function Open-Task($scheduler, [string]$path) {
    $separator = $path.LastIndexOf([char]'\')
    $folder = '\'
    if ($separator -gt 0) { $folder = $path.Substring(0, $separator) }
    $taskFolder = $scheduler.GetFolder($folder)
    $task = $taskFolder.GetTask($path.Substring($separator + 1))
    if ($null -eq $task -or -not [string]::Equals([string]$task.Path, $path, [StringComparison]::Ordinal)) { throw 'CONFLICT' }
    return $task
}

function Confirm-Task($task, $ref) {
    if ([bool]$task.Enabled -ne [bool]$ref.enabled -or (Task-Fingerprint ([string]$task.Xml)) -cne [string]$ref.fingerprint) { throw 'CONFLICT' }
}

function Mutate-Task($request) {
    $ref = $request.ref
    if ($null -eq $ref -or $ref.path -isnot [string] -or -not (Task-PathIsValid $ref.path) -or $ref.enabled -isnot [bool] -or $request.enabled -isnot [bool] -or $ref.fingerprint -isnot [string] -or $ref.fingerprint -cnotmatch '^[0-9a-f]{64}$') { throw 'INVALID_REFERENCE' }
    if (Is-MicrosoftTaskText $ref.path) { throw 'PROTECTED_TASK' }
    $scheduler = New-Object -ComObject 'Schedule.Service'
    $scheduler.Connect()
    $task = Open-Task $scheduler $ref.path
    Confirm-Task $task $ref
    $info = Task-ToggleInfo $task $task.Definition
    if ($null -ne $info.reason) { throw $info.reason }
    if ($info.enabled -ne $ref.enabled -or $info.fingerprint -cne $ref.fingerprint) { throw 'CONFLICT' }
    # Signatures can take time. Refresh the exact task and recheck its definition immediately
    # before the native Enabled setter. Do not touch triggers or registration and never run it.
    $task = Open-Task $scheduler $ref.path
    Confirm-Task $task $ref
    if ([bool]$request.enabled -ne [bool]$task.Enabled) { $task.Enabled = [bool]$request.enabled }
    $updated = Open-Task $scheduler $ref.path
    if ([bool]$updated.Enabled -ne [bool]$request.enabled -or (Task-Fingerprint ([string]$updated.Xml)) -cne $ref.fingerprint) { throw 'TASK_STATE_UNCONFIRMED' }
}

function Mutate-Registry($request) {
    $ref = $request.ref
    $approval = $request.action -eq 'setApproval' -or $request.action -eq 'deleteApproval'
    if (($approval -and -not $modern) -or ($request.action -eq 'deleteRun' -and $modern)) { throw 'UNSUPPORTED_MUTATION' }
    $path = Registry-Path $ref $approval
    $expected = $request.expected
    $write = $request.action -eq 'setApproval' -or $request.action -eq 'restoreRun'
    if ($request.action -eq 'deleteRun') {
        if ($null -eq $expected -or ($expected.kind -cne 'String' -and $expected.kind -cne 'ExpandString')) { throw 'INVALID_VALUE' }
    }
    if ($request.action -eq 'deleteApproval' -and ($null -eq $expected -or $expected.kind -cne 'Binary')) { throw 'INVALID_VALUE' }
    if ($approval -and $null -ne $expected) {
        if ($expected.kind -cne 'Binary') { throw 'INVALID_VALUE' }
        $expectedBytes = [Convert]::FromBase64String([string]$expected.value)
        if ($expectedBytes.Length -ne 12 -or (2, 3, 6, 7 -notcontains [int]$expectedBytes[0])) { throw 'INVALID_VALUE' }
    }
    $data = $null
    $kind = $null
    if ($write) {
        if ($null -eq $request.value) { throw 'INVALID_VALUE' }
        if ($approval) {
            if ($request.value.kind -cne 'Binary') { throw 'INVALID_VALUE' }
            $data = [Convert]::FromBase64String([string]$request.value.value)
            if ($data.Length -ne 12 -or (2, 3, 6, 7 -notcontains [int]$data[0])) { throw 'INVALID_VALUE' }
            $kind = [Microsoft.Win32.RegistryValueKind]::Binary
        } else {
            if ($request.value.kind -cne 'String' -and $request.value.kind -cne 'ExpandString') { throw 'INVALID_VALUE' }
            $data = [string]$request.value.value
            $kind = [Enum]::Parse([Microsoft.Win32.RegistryValueKind], [string]$request.value.kind)
        }
    }
    $view = [string]$ref.view
    if ($approval) { $view = Approval-View $ref }
    $root = $null
    $key = $null
    $runRoot = $null
    $runKey = $null
    try {
        if ($approval -and $ref.source -eq 'run') {
            if ($null -eq $request.expectedRun) { throw 'INVALID_VALUE' }
            $runRoot = Open-Base $ref.scope $ref.view
            $runKey = $runRoot.OpenSubKey("$base\Run", $false)
            Confirm-Value (Read-Value $runKey $ref.name) $request.expectedRun
        }
        if ($approval -and $ref.source -eq 'folder') {
            $shell = New-Object -ComObject 'WScript.Shell'
            $directory = Find-StartupFolder $shell $ref.scope
            if (-not $directory) { throw 'CONFLICT' }
            # Unlike File.Exists, GetAttributes does not confuse denied access with absence.
            $attributes = [IO.File]::GetAttributes([IO.Path]::Combine($directory, $ref.name))
            if (($attributes -band [IO.FileAttributes]::Directory) -ne 0) { throw 'CONFLICT' }
        }
        $root = Open-Base $ref.scope $view
        $key = $root.OpenSubKey($path, $true)
        Confirm-Value (Read-Value $key $ref.name) $expected
        if ($null -ne $runKey) { Confirm-Value (Read-Value $runKey $ref.name) $request.expectedRun }
        if ($write) {
            if ($null -eq $key) {
                $key = $root.CreateSubKey($path)
                Confirm-Value (Read-Value $key $ref.name) $expected
            }
            $key.SetValue($ref.name, $data, $kind)
            Confirm-Value (Read-Value $key $ref.name) $request.value
        } else {
            if ($null -eq $key) { throw 'CONFLICT' }
            $key.DeleteValue($ref.name, $true)
            Confirm-Value (Read-Value $key $ref.name) $null
        }
    } finally {
        if ($null -ne $runKey) { $runKey.Close() }
        Close-Base $runRoot
        if ($null -ne $key) { $key.Close() }
        Close-Base $root
    }
}

try {
    $request = Read-Json $RequestJson
    switch ($request.action) {
        'scan' {
            $machineView = 'default'
            if ($os64) { $machineView = '64' }
            Scan-Run 'user' 'default' 'Run'
            Scan-Run 'user' 'default' 'RunOnce'
            Scan-Run 'machine' $machineView 'Run'
            Scan-Run 'machine' $machineView 'RunOnce'
            if ($os64 -and $registryViewSupported) {
                Scan-Run 'machine' '32' 'Run'
                Scan-Run 'machine' '32' 'RunOnce'
            }
            $shell = $null
            try { $shell = New-Object -ComObject 'WScript.Shell' }
            catch { Warn '无法使用 WScript.Shell；部分启动快捷方式无法解析。' }
            $userFolder = Find-StartupFolder $shell 'user'
            $commonFolder = Find-StartupFolder $shell 'machine'
            Scan-StartupFolder $shell 'user' $userFolder
            Scan-StartupFolder $shell 'machine' $commonFolder
            Write-Json @{ ok = $true; data = @{ entries = $entries.ToArray(); warnings = $warnings.ToArray(); incomplete = $incomplete.ToArray(); modern = $modern; folders = @{ user = $userFolder; machine = $commonFolder }; needsRegistry32 = ($os64 -and -not $registryViewSupported) } }
        }
        'scanTasks' {
            Scan-Tasks
            Write-Json @{ ok = $true; data = @{ entries = $entries.ToArray(); warnings = $warnings.ToArray() } }
        }
        'scanServices' {
            Scan-Services
            $applicationIcons = Get-ServiceIcons $entries
            Write-Json @{ ok = $true; data = @{ entries = $entries.ToArray(); warnings = $warnings.ToArray(); applicationIcons = $applicationIcons } }
        }
        'setTaskEnabled' {
            Mutate-Task $request
            Write-Json @{ ok = $true; data = $null }
        }
        'scanRegistry32' {
            if (-not $os64 -or $native64) { throw 'REGISTRY_VIEW_UNAVAILABLE' }
            Scan-Run 'machine' '32' 'Run'
            Scan-Run 'machine' '32' 'RunOnce'
            Write-Json @{ ok = $true; data = @{ entries = $entries.ToArray(); warnings = $warnings.ToArray(); incomplete = $incomplete.ToArray() } }
        }
        { $_ -eq 'setApproval' -or $_ -eq 'deleteApproval' -or $_ -eq 'deleteRun' -or $_ -eq 'restoreRun' } {
            Mutate-Registry $request
            Write-Json @{ ok = $true; data = $null }
        }
        default { throw 'INVALID_REQUEST' }
    }
} catch {
    $cause = $_.Exception
    while ($null -ne $cause.InnerException) { $cause = $cause.InnerException }
    $message = $cause.Message
    if ($cause -is [UnauthorizedAccessException] -or $cause -is [System.Security.SecurityException]) { $message = 'ACCESS_DENIED' }
    elseif ($cause -is [IO.FileNotFoundException] -or $cause -is [IO.DirectoryNotFoundException]) { $message = 'CONFLICT' }
    elseif ($cause -is [Runtime.InteropServices.COMException]) {
        if ($cause.ErrorCode -eq -2147024891) { $message = 'ACCESS_DENIED' } # 0x80070005
        elseif ($cause.ErrorCode -eq -2147024894 -or $cause.ErrorCode -eq -2147024893) { $message = 'CONFLICT' }
    }
    Write-Json @{ ok = $false; error = $message }
}

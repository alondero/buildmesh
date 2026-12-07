[CmdletBinding(SupportsShouldProcess)]
param([switch]$Dev, [switch]$Disable)

$ErrorActionPreference = 'Stop'
$image = if ($Dev) { 'buildmesh-dev.exe' } else { 'buildmesh.exe' }
$subkey = "SOFTWARE\Microsoft\Windows\Windows Error Reporting\LocalDumps\$image"
$dumpFolder = '%LOCALAPPDATA%\CrashDumps'
$settings = @{
    DumpFolder = $dumpFolder
    DumpCount = 5
    DumpType = 1
}

$view = if ([Environment]::Is64BitOperatingSystem) {
    [Microsoft.Win32.RegistryView]::Registry64
} else {
    [Microsoft.Win32.RegistryView]::Default
}
$registry = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
    [Microsoft.Win32.RegistryHive]::LocalMachine, $view
)
try {
    $existing = $registry.OpenSubKey($subkey)
    if ($existing) {
        try {
            foreach ($name in $existing.GetValueNames()) {
                $value = $existing.GetValue(
                    $name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
                )
                if (!$settings.ContainsKey($name) -or $settings[$name] -cne $value) {
                    throw "An existing LocalDumps configuration for $image has custom values. Review HKLM\$subkey before changing it."
                }
            }
            if ($existing.SubKeyCount -ne 0) {
                throw "An existing LocalDumps configuration for $image has subkeys. Review HKLM\$subkey before changing it."
            }
        } finally {
            $existing.Dispose()
        }
    }

    if ($Disable -and !$existing) { return }
    $action = if ($Disable) { 'Remove Buildmesh LocalDumps settings' } else { 'Enable five Buildmesh minidumps per user' }
    if (!$PSCmdlet.ShouldProcess("HKLM\$subkey", $action)) { return }

    $principal = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if (!$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run this script from an administrator PowerShell to change Windows Error Reporting settings.'
    }

    if ($Disable) {
        $registry.DeleteSubKey($subkey, $false)
        Write-Output 'Removed the Buildmesh LocalDumps settings. Existing dumps are still on disk.'
    } else {
        $key = $registry.CreateSubKey($subkey)
        try {
            $key.SetValue('DumpFolder', $dumpFolder, [Microsoft.Win32.RegistryValueKind]::ExpandString)
            $key.SetValue('DumpCount', $settings.DumpCount, [Microsoft.Win32.RegistryValueKind]::DWord)
            $key.SetValue('DumpType', $settings.DumpType, [Microsoft.Win32.RegistryValueKind]::DWord)
        } finally {
            $key.Dispose()
        }
        Write-Output "Minidumps enabled for $image. Dumps go to $dumpFolder for the crashing user."
    }
} finally {
    $registry.Dispose()
}

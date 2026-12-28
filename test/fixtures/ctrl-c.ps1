param([Parameter(Mandatory)][uint32]$TargetId)
$ErrorActionPreference = 'Stop'
Add-Type -Namespace Win32 -Name Console -MemberDefinition @'
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool FreeConsole();
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool AttachConsole(uint processId);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool GenerateConsoleCtrlEvent(uint ctrlEvent, uint groupId);
'@
[void][Win32.Console]::FreeConsole()
if (-not [Win32.Console]::AttachConsole($TargetId)) { exit 2 }
[void][Win32.Console]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)
if (-not [Win32.Console]::GenerateConsoleCtrlEvent(0, 0)) { exit 3 }
Start-Sleep -Milliseconds 200
exit 0

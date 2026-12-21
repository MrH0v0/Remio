[CmdletBinding()]
param(
    [ValidateRange(1, 65535)][int]$Port = 3380,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Get-Item -LiteralPath (Join-Path $PSScriptRoot '..')).FullName
$nodePath = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$taskName = 'RemioServer'
$wscriptPath = Join-Path $env:SystemRoot 'System32\wscript.exe'
$runnerPath = Join-Path $PSScriptRoot 'remio-daemon-runner.js'
$entryPath = Join-Path $PSScriptRoot 'remio-daemon-entry.mjs'
$arguments = '//B //Nologo //E:JScript "{0}" "{1}" "{2}" --port {3}' -f $runnerPath, $nodePath, $entryPath, $Port
if ($DryRun) {
    Write-Output "Would register and start $taskName at logon for http://127.0.0.1:$Port"
    Write-Output "Working directory: $repoRoot"
    Write-Output "Executable: $wscriptPath $arguments"
    Write-Output "Log: $(Join-Path $env:USERPROFILE '.remio\logs\remio-server.log')"
    return
}

$userId = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$action = New-ScheduledTaskAction -Execute $wscriptPath -Argument $arguments -WorkingDirectory $repoRoot
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $userId
$principal = New-ScheduledTaskPrincipal -UserId $userId -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Output "Registered $taskName for http://127.0.0.1:$Port"

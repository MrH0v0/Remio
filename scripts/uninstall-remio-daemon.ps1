[CmdletBinding()]
param(
    [ValidateRange(1, 65535)][int]$Port = 3380,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$taskName = 'RemioServer'
if ($DryRun) {
    Write-Output "Would stop and unregister $taskName (http://127.0.0.1:$Port)"
    return
}

$task = Get-ScheduledTask -TaskPath '\' | Where-Object TaskName -eq $taskName
if ($task) {
    if ($task.State -eq 'Running') { Stop-ScheduledTask -InputObject $task }
    Unregister-ScheduledTask -InputObject $task -Confirm:$false
}
Write-Output "$taskName is unregistered."

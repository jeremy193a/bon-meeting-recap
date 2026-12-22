# Registers the hidden AGY bridge startup command for the Docker deployment.
$ErrorActionPreference = 'Stop'

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$startupDir = [Environment]::GetFolderPath('Startup')
$startupFile = Join-Path $startupDir 'BonMeetingRecapHostServices.vbs'

function To-VbsPath([string] $path) {
  return $path.Replace('"', '""')
}

$bridge = To-VbsPath (Join-Path $repoRoot 'start-agy-bridge.bat')
$vbs = @"
Set shell = CreateObject("WScript.Shell")
shell.Run "cmd.exe /c ""$bridge""", 0, False
"@

Set-Content -Path $startupFile -Value $vbs -Encoding ASCII
Write-Host "Auto-start enabled: $startupFile"

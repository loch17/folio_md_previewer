$ErrorActionPreference = "Stop"
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$DefaultRoot = "E:\EdgeAI_Learning"
if (-not (Test-Path $DefaultRoot)) {
    $DefaultRoot = Split-Path -Parent (Split-Path -Parent $ScriptDir)
}

$PythonExe = "D:\EdgeAI\.venv\Scripts\python.exe"
if (-not (Test-Path $PythonExe)) {
    $PythonExe = "python"
}

& $PythonExe "$ScriptDir\server.py" --root $DefaultRoot --port 8765 --open @args

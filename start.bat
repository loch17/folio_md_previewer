@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
set "PY_EXE=D:\EdgeAI\.venv\Scripts\python.exe"
if not exist "%PY_EXE%" set "PY_EXE=python"
set "ROOT_DIR=E:\EdgeAI_Learning"
if not exist "%ROOT_DIR%" set "ROOT_DIR=%CD%"
"%PY_EXE%" "%SCRIPT_DIR%server.py" --root "%ROOT_DIR%" --port 8765 --open %*

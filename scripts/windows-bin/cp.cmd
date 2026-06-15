@echo off
if "%~1"=="-R" (
  xcopy "%~2" "%~3" /E /I /Y >nul
) else (
  copy /Y "%~1" "%~2" >nul
)

@echo off
call "%~dp0build_and_run.bat" --docker=true %*
exit /b %errorlevel%

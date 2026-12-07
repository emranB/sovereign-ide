@echo off
node "%~dp0src\launch.mjs" %*
exit /b %errorlevel%

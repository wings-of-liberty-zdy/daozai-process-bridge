@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if not errorlevel 1 goto run
echo 没有找到 Node.js（需要 18 或更高版本），正在尝试用 winget 安装 Node.js LTS...
where winget >nul 2>nul
if errorlevel 1 goto manual
winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
echo.
echo 安装完成后，请关闭本窗口，重新双击 quick-start.cmd。
pause
exit /b 0
:manual
start "" "https://nodejs.org/zh-cn/download"
echo 请安装 Node.js 18+ 后，重新双击 quick-start.cmd。
pause
exit /b 0
:run
node quick-start.mjs %*
echo.
pause
exit /b 0

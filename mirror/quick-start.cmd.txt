@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

rem Prefer the Node runtime bundled here: runtime\node.exe (official nodejs.org win-x64 zip; nothing to install).
rem Otherwise use the system node, which must be version 18 or newer.
set "NODE_EXE=node"
if exist "%~dp0runtime\node.exe" set "NODE_EXE=%~dp0runtime\node.exe"

if exist "%~dp0runtime\node.exe" goto checkver
where node >nul 2>nul
if errorlevel 1 goto askinstall
goto checkver

:checkver
"%NODE_EXE%" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 18 ? 0 : 1)"
if errorlevel 1 goto oldnode
goto run

:askinstall
echo 没有检测到 Node.js，需要 18 或更高版本。
echo 是否现在用 winget 安装 Node.js LTS？
echo   - 会用 winget 的官方包 OpenJS.NodeJS.LTS 安装，并接受该包要求的来源与许可协议。
echo   - 不想现在装就按 N：会打开 nodejs.org 下载页，你手动装好后再双击本脚本。
echo   - 或者直接下载带运行时的完整包，解压后双击这个脚本即可，不用安装 Node。
set /p CHOICE=请输入 Y 或 N 后回车: 
if /i "%CHOICE%"=="Y" goto install
echo 没有安装依赖。已打开下载页，请手动安装 Node.js 18+ 后再双击 quick-start.cmd。
start "" "https://nodejs.org/zh-cn/download"
pause
exit /b 1

:install
where winget >nul 2>nul
if errorlevel 1 goto nowinget
winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
if errorlevel 1 goto installfailed
where node >nul 2>nul
if errorlevel 1 goto refreshneeded
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 18 ? 0 : 1)"
if errorlevel 1 goto oldnode
goto run

:nowinget
echo 没有找到 winget，无法自动安装。没有安装任何东西。
echo 请手动安装 Node.js 18+ 后再双击 quick-start.cmd（已打开下载页）。
start "" "https://nodejs.org/zh-cn/download"
pause
exit /b 1

:installfailed
echo winget 安装没有成功，可能被取消或出错。没有完成依赖安装。
echo 你可以手动安装 Node.js 18+ 后再双击 quick-start.cmd。
pause
exit /b 1

:refreshneeded
echo Node.js 看起来已经装上，但这个窗口的 PATH 还没刷新。
echo 请关闭本窗口，重新双击 quick-start.cmd 再检查一次。
pause
exit /b 1

:oldnode
echo 检测到的 Node.js 版本低于 18，不满足要求。
"%NODE_EXE%" -v
echo 请升级到 Node.js 18 或更高版本后再双击 quick-start.cmd。
pause
exit /b 1

:run
"%NODE_EXE%" quick-start.mjs %*
echo.
pause
exit /b 0

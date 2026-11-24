@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动抖音无水印下载助手...
node server.js
pause

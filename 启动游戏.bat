@echo off
chcp 65001 >nul
setlocal EnableExtensions
cd /d "%~dp0"
title 天问二号 · 2016 HO3 采样模拟器

rem ────────────────────────────────────────────────────────────────
rem  用带 --allow-file-access-from-files 的独立浏览器窗口打开 index.html。
rem  原因：浏览器禁止 file:// 页面加载 ES 模块（js/*.js）和读取 assets/asteroid.bin。
rem  这个开关只对「本次新启动的浏览器进程」生效，所以必须配一个独立的用户目录；
rem  否则 Chrome / Edge 已在运行时，新标签页会交给旧进程，开关不生效。
rem ────────────────────────────────────────────────────────────────

rem  PAGE 只能是纯文件路径：写成 "index.html?via=bat" 会被 Chrome 当成路径的一部分（? 编码成 %3F），找不到文件。
set "PAGE=%~dp0index.html"
set "FLAGS=--allow-file-access-from-files --no-first-run --no-default-browser-check"
set "PROFILE=%TEMP%\tianwen2-browser"

for %%B in (
  "%ProgramFiles%\Google\Chrome\Application\chrome.exe"
  "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
  "%LocalAppData%\Google\Chrome\Application\chrome.exe"
  "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
  "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
) do (
  if exist %%B (
    echo 正在启动：%%~B
    start "" %%B --user-data-dir="%PROFILE%" %FLAGS% "%PAGE%"
    exit /b 0
  )
)

echo 没有找到 Chrome 或 Edge。
echo 请手动给浏览器快捷方式加上这两个开关后再打开 index.html：
echo   --user-data-dir="%PROFILE%" --allow-file-access-from-files
exit /b 1

@echo off
rem Mo Program Output bang Chrome: cua so rieng, tu phat tieng (khong can click).
rem Keo cua so sang man hinh HDMI roi bam F (hoac double-click) de fullscreen.
set PORT=3000
for /f "tokens=2 delims==" %%a in ('findstr /b "PORT=" "%~dp0server\.env" 2^>nul') do set PORT=%%a
set URL=http://localhost:%PORT%/program

set CHROME=%ProgramFiles%\Google\Chrome\Application\chrome.exe
if not exist "%CHROME%" set CHROME=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe
if not exist "%CHROME%" set CHROME=%LocalAppData%\Google\Chrome\Application\chrome.exe
if not exist "%CHROME%" (
  echo Khong tim thay Chrome, mo bang trinh duyet mac dinh.
  start "" "%URL%"
  exit /b 0
)
start "" "%CHROME%" --new-window --app="%URL%" --autoplay-policy=no-user-gesture-required

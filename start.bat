@echo off
title Hybrid Stage Server
cd /d "%~dp0server"

where node >nul 2>nul
if errorlevel 1 goto :nonode

if exist ".env" goto :envok
echo Lan dau chay: tao file cau hinh .env
copy /y ".env.example" ".env" >nul
set /p OPPW=Nhap mat khau Operator: 
powershell -NoProfile -Command "(Get-Content '.env') -replace '^OPERATOR_PASSWORD=.*', ('OPERATOR_PASSWORD=' + $env:OPPW) | Set-Content -Encoding UTF8 '.env'"
set OPPW=
:envok

rem kiem tra thu vien moi them gan nhat (livekit-client) de ban cu tu cai bo sung
if exist "node_modules\livekit-client\" goto :depsok
echo Dang cai dat thu vien - chi lan dau...
call npm install
if errorlevel 1 goto :npmfail
:depsok

set PORT=3000
for /f "tokens=2 delims==" %%a in ('findstr /b "PORT=" .env') do set PORT=%%a
set HTTPS_PORT=3001
for /f "tokens=2 delims==" %%a in ('findstr /b "HTTPS_PORT=" .env') do set HTTPS_PORT=%%a

echo.
echo  Hybrid Stage dang chay:
echo    Sanh cho   http://localhost:%PORT%/
echo    Operator   http://localhost:%PORT%/operator
echo    Program    http://localhost:%PORT%/program  - dung open-program.bat
echo.
echo  May KHAC trong mang LAN muon share man hinh: dung link HTTPS
echo    https://IP-may-nay:%HTTPS_PORT%/   - IP cu the in ben duoi khi server chay
echo    Lan dau trinh duyet canh bao chung chi: bam Nang cao - Tiep tuc truy cap
echo  Dong cua so nay de tat server.
echo.

start "" /b cmd /c "timeout /t 2 >nul & start http://localhost:%PORT%/operator"
node index.js
pause
exit /b 0

:nonode
echo [LOI] Chua cai Node.js. Tai ban LTS tai https://nodejs.org roi chay lai file nay.
start "" https://nodejs.org
pause
exit /b 1

:npmfail
echo [LOI] npm install that bai. Xem thong bao loi o tren.
pause
exit /b 1

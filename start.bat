@echo off
cd /d "%~dp0"
if not exist node_modules call npm install
echo Starting the MoodieFoodie USER app on http://localhost:3000
node backend.js
pause

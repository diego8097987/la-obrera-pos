@echo off
title Publicar Actualizacion Automatica - LA OBRERA POS
cd /d "%~dp0"
echo ===============================================================
echo   PUBLICAR NUEVA ACTUALIZACION AUTOMATICA - LA OBRERA POS
echo ===============================================================
echo.
echo Esto compilara Setup + Portable y enviara la actualizacion
echo automaticamente a todos los equipos sin borrar pedidos ni datos.
echo.
npm.cmd run release:patch
echo.
pause

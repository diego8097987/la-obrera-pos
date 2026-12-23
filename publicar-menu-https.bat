@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo =====================================================================
echo  LA OBRERA Grill Asadero - Publicar Menu Digital HTTPS Oficial (SSL)
echo =====================================================================
echo.
echo 1/2 Compilando version web segura con encabezados CSP/HSTS...
call npm.cmd run build
if errorlevel 1 (
  echo.
  echo [ERROR] Fallo la compilacion web.
  pause
  exit /b 1
)
echo.
echo 2/2 Publicando en Firebase Hosting Oficial (https://poslaobrera.web.app) y Reglas Firestore...
call npx.cmd firebase-tools deploy --project poslaobrera --only hosting,firestore:rules
if errorlevel 1 (
  echo.
  echo [INFO] Iniciando sesion en Firebase CLI con tu cuenta Google...
  call npx.cmd firebase-tools login
  if errorlevel 1 (
    echo [ERROR] No se completo el inicio de sesion en Firebase.
    pause
    exit /b 1
  )
  echo.
  echo Reintentando publicacion en https://poslaobrera.web.app ...
  call npx.cmd firebase-tools deploy --project poslaobrera --only hosting,firestore:rules
  if errorlevel 1 (
    echo [ERROR] No se pudo publicar. Verifica que iniciaste sesion con d.olivares.imilenio@gmail.com.
    pause
    exit /b 1
  )
)
echo.
echo [LISTO] Tu menu digital seguro esta activo en:
echo         https://poslaobrera.web.app
echo.
echo Ahora selecciona https://poslaobrera.web.app en "Pedidos QR" dentro del POS
echo para generar tus tarjetas QR con candado HTTPS verificado por Google.
echo.
pause

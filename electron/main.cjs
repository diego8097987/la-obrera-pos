'use strict';

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {
  app,
  BrowserWindow,
  Menu,
  clipboard,
  dialog,
  ipcMain,
  powerMonitor,
  session,
  shell,
} = require('electron');
const { startStaticServer } = require('./static-server.cjs');

const APP_ID = 'com.laobrera.grill.pos';
const DEV_SERVER_URL = process.env.ELECTRON_DEV_URL || 'http://127.0.0.1:3000';

// Hosts allowed to open interactive OAuth popups (Firebase / Google Sign-In)
const AUTH_POPUP_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  'poslaobrera.firebaseapp.com',
  'accounts.google.com',
  'apis.google.com',
  'accounts.youtube.com',
  'myaccount.google.com',
]);

let mainWindow = null;
let staticServer = null;
let updater = null;
let isShuttingDown = false;

app.setAppUserModelId(APP_ID);

// Ensure only one instance of LA OBRERA POS runs per Windows user session
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
}

function getCleanChromeUserAgent(rawUa) {
  return String(rawUa || '')
    .replace(/\sElectron\/[\d.]+/g, '')
    .replace(/\sla-obrera-pos\/[\d.]+/gi, '')
    .replace(/\sLA OBRERA POS\/[\d.]+/gi, '');
}

function isAllowedAuthPopupUrl(rawUrl) {
  if (!rawUrl || rawUrl === 'about:blank') return true;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    if (AUTH_POPUP_HOSTS.has(parsed.hostname)) return true;
    if (parsed.hostname.endsWith('.firebaseapp.com')) return true;
    if (parsed.hostname.endsWith('.google.com')) return true;
    if (parsed.hostname.endsWith('.googleusercontent.com')) return true;
    return false;
  } catch {
    return false;
  }
}

function resolveWindowIcon() {
  const candidates = [
    path.join(process.resourcesPath || '', 'icon.ico'),
    path.join(process.resourcesPath || '', 'icon.png'),
    path.join(__dirname, '..', 'build', 'icon.ico'),
    path.join(__dirname, '..', 'build', 'icon.png'),
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function broadcastToWindows(channel, payload) {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }
}

/**
 * Lazy-loads electron-updater only after the main window has painted (or on first IPC request)
 * so cold startup never blocks parsing updater dependencies from app.asar.
 */
function ensureUpdater() {
  if (!updater) {
    const { DesktopUpdater } = require('./updater.cjs');
    updater = new DesktopUpdater({
      onBeforeQuitForInstall: cleanupResources,
      broadcast: broadcastToWindows,
    });
  }
  return updater;
}

function buildAppMenu() {
  const template = [
    {
      label: 'Archivo',
      submenu: [
        {
          label: 'Imprimir pantalla / ticket',
          accelerator: 'CmdOrCtrl+P',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.print({ silent: false, printBackground: true });
            }
          },
        },
        { type: 'separator' },
        {
          label: 'Buscar actualizaciones',
          click: () => {
            void ensureUpdater().checkForUpdates({ silent: false });
          },
        },
        { type: 'separator' },
        {
          label: 'Salir',
          accelerator: 'Alt+F4',
          role: 'quit',
        },
      ],
    },
    {
      label: 'Edición',
      submenu: [
        { label: 'Deshacer', role: 'undo' },
        { label: 'Rehacer', role: 'redo' },
        { type: 'separator' },
        { label: 'Cortar', role: 'cut' },
        { label: 'Copiar', role: 'copy' },
        { label: 'Pegar', role: 'paste' },
        { label: 'Seleccionar todo', role: 'selectAll' },
      ],
    },
    {
      label: 'Ver',
      submenu: [
        { label: 'Recargar', role: 'reload' },
        { label: 'Forzar recarga', role: 'forceReload' },
        { type: 'separator' },
        { label: 'Restablecer zoom', role: 'resetZoom' },
        { label: 'Acercar', role: 'zoomIn' },
        { label: 'Alejar', role: 'zoomOut' },
        { type: 'separator' },
        { label: 'Pantalla completa', role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Ayuda',
      submenu: [
        {
          label: 'Buscar actualizaciones...',
          click: () => {
            void ensureUpdater().checkForUpdates({ silent: false });
          },
        },
        { type: 'separator' },
        {
          label: 'Acerca de LA OBRERA POS',
          click: () => {
            void dialog.showMessageBox(mainWindow || undefined, {
              type: 'info',
              title: 'Acerca de LA OBRERA POS',
              message: 'LA OBRERA Grill Asadero — Sistema POS, Cocina y Caja',
              detail: `Versión instalada: v${app.getVersion()}\nSistema operativo: Windows (${process.arch})\nSincronización en tiempo real con Firebase y actualizaciones automáticas sin desinstalar.`,
              buttons: ['Aceptar'],
            });
          },
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function configureDownloads() {
  session.defaultSession.on('will-download', (_event, item) => {
    const filename = item.getFilename() || 'documento-la-obrera.pdf';
    const downloadsDir = app.getPath('downloads');
    item.setSaveDialogOptions({
      title: 'Guardar archivo — LA OBRERA POS',
      defaultPath: path.join(downloadsDir, filename),
    });
  });
}

function getPersistentStatePath() {
  return path.join(app.getPath('userData'), 'pos-persistent-state.json');
}

function readPersistentStateMap() {
  try {
    const filePath = getPersistentStatePath();
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof k === 'string' && typeof v === 'string') {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function writePersistentStateMap(map) {
  const filePath = getPersistentStatePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(map);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, serialized, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup failure
    }
    // Fallback direct write when Windows antivirus/indexer briefly locks rename
    fs.writeFileSync(filePath, serialized, 'utf8');
  }
}

function getLightweightUpdaterState() {
  if (updater) return updater.getState();
  let hasConfiguredChannel = Boolean(process.env.OBRERA_UPDATE_URL);
  if (!hasConfiguredChannel) {
    try {
      const bundledPath = path.join(__dirname, 'update-config.json');
      if (fs.existsSync(bundledPath)) {
        const parsed = JSON.parse(fs.readFileSync(bundledPath, 'utf8'));
        if (typeof parsed.updateUrl === 'string' && parsed.updateUrl.trim()) {
          hasConfiguredChannel = true;
        }
      }
    } catch {
      // Ignore config read failure
    }
  }
  const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_FILE);
  return {
    currentVersion: app.getVersion(),
    isPackaged: app.isPackaged || process.env.OBRERA_FORCE_DEV_UPDATER === '1',
    mode: isPortable ? 'portable' : 'installed',
    autoDownload: true,
    status: hasConfiguredChannel ? 'idle' : 'not-configured',
    availableVersion: null,
    releaseDate: null,
    releaseNotes: '',
    progress: null,
    errorMessage: null,
    lastCheckedAt: null,
  };
}

function getCashCutsDirectory() {
  const docsDir = app.getPath('documents');
  const cutsDir = path.join(docsDir, 'LA OBRERA POS', 'Cortes de Caja');
  fs.mkdirSync(cutsDir, { recursive: true });
  return cutsDir;
}

function getQrCardsDirectory() {
  const downloadsDir = app.getPath('downloads');
  const cardsDir = path.join(downloadsDir, 'Tarjetas QR LA OBRERA');
  fs.mkdirSync(cardsDir, { recursive: true });
  return cardsDir;
}

function getDetectedLanOrigins(port) {
  if (!port) return [];
  const candidates = [];
  try {
    const nets = os.networkInterfaces();
    for (const [ifaceName, ifaceList] of Object.entries(nets)) {
      if (!Array.isArray(ifaceList)) continue;
      for (const info of ifaceList) {
        if (!info || info.family !== 'IPv4' || info.internal || !info.address) continue;
        const ip = info.address;
        // Skip APIPA link-local (169.254.x.x), loopback (127.x.x.x), and unspecified (0.0.0.0)
        if (ip.startsWith('169.254.') || ip.startsWith('127.') || ip === '0.0.0.0') continue;
        const lowerName = String(ifaceName || '').toLowerCase();
        const isVirtual =
          /virtual|vmware|vbox|vethernet|hyper-v|wsl|docker|bluetooth|tunnel|loopback/.test(
            lowerName
          );
        const isWifiOrEth = /wi-?fi|wlan|wireless|ethernet|eth\d|lan/.test(lowerName);
        let score = 0;
        if (!isVirtual) score += 100;
        if (isWifiOrEth) score += 50;
        if (ip.startsWith('192.168.')) score += 30;
        else if (ip.startsWith('10.')) score += 20;
        else if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)) score += 10;
        candidates.push({ origin: `http://${ip}:${port}`, score });
      }
    }
  } catch {
    // Ignore network enumeration issues
  }
  candidates.sort((a, b) => b.score - a.score);
  return Array.from(new Set(candidates.map((c) => c.origin)));
}

function isLocalQrPreviewUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return parsed.searchParams.has('mesa') || parsed.searchParams.has('pedido');
  } catch {
    return false;
  }
}

function registerIpcHandlers() {
  ipcMain.handle('app:get-version', () => app.getVersion());

  ipcMain.handle('app:copy-to-clipboard', (_event, rawText) => {
    try {
      const value = String(rawText ?? '');
      if (!value) return false;
      clipboard.writeText(value);
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('app:get-network-info', () => {
    const port = staticServer?.port || null;
    return {
      port,
      lanOrigins: getDetectedLanOrigins(port),
    };
  });

  ipcMain.handle('app:open-external', async (_event, rawUrl) => {
    try {
      const parsed = new URL(String(rawUrl || ''));
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        await shell.openExternal(parsed.toString());
      }
    } catch {
      // Ignore invalid external URLs
    }
  });

  ipcMain.handle('files:save-cash-cut-pdf', async (_event, payload) => {
    try {
      const rawName = String(payload?.filename || 'corte-caja-la-obrera.pdf');
      const safeName = path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_') || 'corte-caja.pdf';
      const base64Data = String(payload?.base64Data || '');
      if (!base64Data) {
        return { ok: false, error: 'El PDF está vacío.' };
      }

      const cutsDir = getCashCutsDirectory();
      const parsed = path.parse(safeName);
      let targetPath = path.join(cutsDir, safeName);
      if (fs.existsSync(targetPath)) {
        const stamp = new Date()
          .toISOString()
          .replace(/[:.]/g, '-')
          .slice(11, 19);
        targetPath = path.join(cutsDir, `${parsed.name}-${stamp}${parsed.ext || '.pdf'}`);
      }

      const pdfBuffer = Buffer.from(base64Data, 'base64');
      fs.writeFileSync(targetPath, pdfBuffer);
      return { ok: true, savedPath: targetPath, folderPath: cutsDir };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'No se pudo guardar el archivo PDF.',
      };
    }
  });

  ipcMain.handle('files:open-cash-cuts-folder', async () => {
    try {
      const cutsDir = getCashCutsDirectory();
      await shell.openPath(cutsDir);
      return { ok: true, folderPath: cutsDir };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'No se pudo abrir la carpeta de cortes.',
      };
    }
  });

  ipcMain.handle('files:save-qr-card-image', async (_event, payload) => {
    try {
      const rawName = String(payload?.filename || 'Tarjeta-QR-Mesa.png');
      const safeName =
        path.basename(rawName).replace(/[^a-zA-Z0-9._-]/g, '_') || 'Tarjeta-QR-Mesa.png';
      const base64Data = String(payload?.base64Data || '').replace(/^data:image\/png;base64,/, '');
      if (!base64Data) {
        return { ok: false, error: 'La imagen de la tarjeta está vacía.' };
      }

      const cardsDir = getQrCardsDirectory();
      const targetPath = path.join(cardsDir, safeName.endsWith('.png') ? safeName : `${safeName}.png`);
      const pngBuffer = Buffer.from(base64Data, 'base64');
      fs.writeFileSync(targetPath, pngBuffer);
      return { ok: true, savedPath: targetPath, folderPath: cardsDir, filename: path.basename(targetPath) };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'No se pudo guardar la tarjeta QR.',
      };
    }
  });

  ipcMain.handle('files:open-qr-cards-folder', async () => {
    try {
      const cardsDir = getQrCardsDirectory();
      await shell.openPath(cardsDir);
      return { ok: true, folderPath: cardsDir };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'No se pudo abrir la carpeta de tarjetas QR.',
      };
    }
  });

  ipcMain.handle('storage:get-all', () => {
    return readPersistentStateMap();
  });

  ipcMain.handle('storage:set-item', (_event, payload) => {
    try {
      const key = String(payload?.key || '').slice(0, 120);
      const value = String(payload?.value ?? '');
      if (!key || value.length > 2 * 1024 * 1024) return false;
      const map = readPersistentStateMap();
      map[key] = value;
      writePersistentStateMap(map);
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('storage:remove-item', (_event, rawKey) => {
    try {
      const key = String(rawKey || '').slice(0, 120);
      if (!key) return false;
      const map = readPersistentStateMap();
      if (key in map) {
        delete map[key];
        writePersistentStateMap(map);
      }
      return true;
    } catch {
      return false;
    }
  });

  ipcMain.handle('printer:list', async () => {
    try {
      if (!mainWindow || mainWindow.isDestroyed()) return [];
      const printers = await mainWindow.webContents.getPrintersAsync();
      return (Array.isArray(printers) ? printers : [])
        .map((p) => ({
          name: String(p.name || ''),
          displayName: String(p.displayName || p.name || ''),
          description: String(p.description || ''),
          isDefault: Boolean(p.isDefault),
          status: typeof p.status === 'number' ? p.status : 0,
        }))
        .filter((p) => p.name.length > 0)
        .sort((a, b) => {
          if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
          return a.displayName.localeCompare(b.displayName, 'es-MX');
        });
    } catch {
      return [];
    }
  });

  ipcMain.handle('printer:print-ticket', async (_event, payload) => {
    const html = typeof payload?.html === 'string' ? payload.html : '';
    if (!html || html.length > 512 * 1024) {
      return { ok: false, error: 'El contenido del ticket está vacío o es demasiado grande.' };
    }

    const paperFormat =
      payload?.paperFormat === '58mm' || payload?.paperFormat === 'standard'
        ? payload.paperFormat
        : '80mm';
    const rawDeviceName = typeof payload?.deviceName === 'string' ? payload.deviceName.trim() : '';
    const requestedSilent = Boolean(payload?.silent);
    const copies = Math.min(5, Math.max(1, Math.floor(Number(payload?.copies) || 1)));

    const winWidth = paperFormat === '58mm' ? 240 : paperFormat === '80mm' ? 320 : 820;
    const printWin = new BrowserWindow({
      show: false,
      width: winWidth,
      height: 700,
      backgroundColor: '#ffffff',
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
      },
    });

    const runPrint = (silentMode, deviceName) =>
      new Promise((resolve) => {
        const opts = {
          silent: silentMode,
          printBackground: true,
          color: false,
          copies,
          margins:
            paperFormat === 'standard'
              ? { marginType: 'default' }
              : { marginType: 'none' },
        };
        if (deviceName) {
          opts.deviceName = deviceName;
        }
        try {
          printWin.webContents.print(opts, (success, failureReason) => {
            resolve({
              ok: Boolean(success),
              error: success ? undefined : String(failureReason || 'No se pudo completar la impresión.'),
            });
          });
        } catch (err) {
          resolve({
            ok: false,
            error: err instanceof Error ? err.message : 'Error al enviar el ticket a la impresora.',
          });
        }
      });

    try {
      const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
      await printWin.loadURL(dataUrl);
      await new Promise((resolve) => setTimeout(resolve, 140));

      // Verify chosen printer still exists in Windows; if not, clear deviceName so Windows dialog / default takes over
      let resolvedDeviceName = rawDeviceName;
      if (resolvedDeviceName) {
        try {
          const installed = await printWin.webContents.getPrintersAsync();
          const exists = installed.some((p) => p.name === resolvedDeviceName);
          if (!exists) {
            resolvedDeviceName = '';
          }
        } catch {
          // Keep requested deviceName if enumeration fails
        }
      }

      if (requestedSilent) {
        const silentResult = await runPrint(true, resolvedDeviceName || undefined);
        if (silentResult.ok) {
          return {
            ok: true,
            mode: 'silent',
            deviceName: resolvedDeviceName || 'Impresora predeterminada',
          };
        }
        // Automatic universal fallback: if any printer driver rejects silent mode (e.g. PDF, virtual, or strict driver),
        // open the native Windows print dialog so EVERY printer works without exception.
        const fallbackResult = await runPrint(false, resolvedDeviceName || undefined);
        if (fallbackResult.ok) {
          return {
            ok: true,
            mode: 'dialog-fallback',
            deviceName: resolvedDeviceName || 'Diálogo del sistema',
          };
        }
        return fallbackResult;
      }

      const dialogResult = await runPrint(false, resolvedDeviceName || undefined);
      if (dialogResult.ok) {
        return {
          ok: true,
          mode: 'dialog',
          deviceName: resolvedDeviceName || 'Diálogo del sistema',
        };
      }
      return dialogResult;
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'No se pudo preparar el ticket para imprimir.',
      };
    } finally {
      if (!printWin.isDestroyed()) {
        printWin.destroy();
      }
    }
  });

  ipcMain.handle('updater:get-state', () => {
    return getLightweightUpdaterState();
  });

  ipcMain.handle('updater:check', async (_event, opts) => {
    const silent = Boolean(opts && opts.silent === true);
    return ensureUpdater().checkForUpdates({ silent });
  });

  ipcMain.handle('updater:download', async () => {
    return ensureUpdater().downloadUpdate();
  });

  ipcMain.handle('updater:install', async () => {
    return ensureUpdater().installUpdate();
  });
}

async function createMainWindow() {
  let startUrl = DEV_SERVER_URL;

  if (app.isPackaged || process.env.OBRERA_SERVE_DIST === '1') {
    const distDir = path.join(__dirname, '..', 'dist');
    try {
      // Bind on all interfaces so mobile phones on the restaurant Wi-Fi can scan & open QR links
      staticServer = await startStaticServer(distDir, { host: '0.0.0.0' });
    } catch {
      staticServer = await startStaticServer(distDir, { host: '127.0.0.1' });
    }
    startUrl = staticServer.url;
  }

  mainWindow = new BrowserWindow({
    width: 1366,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    show: false,
    backgroundColor: '#0e0c0b',
    title: `LA OBRERA Grill Asadero — POS v${app.getVersion()}`,
    icon: resolveWindowIcon(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  const cleanUa = getCleanChromeUserAgent(mainWindow.webContents.getUserAgent());
  mainWindow.webContents.setUserAgent(cleanUa);

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isLocalQrPreviewUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 460,
          height: 820,
          parent: mainWindow,
          modal: false,
          autoHideMenuBar: true,
          backgroundColor: '#0e0c0b',
          title: 'LA OBRERA — Vista Previa Menú QR',
          icon: resolveWindowIcon(),
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }

    if (isAllowedAuthPopupUrl(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 520,
          height: 680,
          parent: mainWindow,
          modal: false,
          autoHideMenuBar: true,
          backgroundColor: '#ffffff',
          webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
          },
        },
      };
    }

    if (url.startsWith('https://') || url.startsWith('http://')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('did-create-window', (childWin) => {
    childWin.webContents.setUserAgent(cleanUa);
    childWin.webContents.on('will-navigate', (event, targetUrl) => {
      if (!isAllowedAuthPopupUrl(targetUrl) && !isLocalQrPreviewUrl(targetUrl)) {
        event.preventDefault();
      }
    });
  });

  mainWindow.webContents.on('will-navigate', (event, targetUrl) => {
    try {
      const targetOrigin = new URL(targetUrl).origin;
      const startOrigin = new URL(startUrl).origin;
      if (targetOrigin === startOrigin || isAllowedAuthPopupUrl(targetUrl)) {
        return;
      }
    } catch {
      // Fall through and block invalid URLs
    }
    event.preventDefault();
  });

  let windowRevealed = false;
  const revealWindow = () => {
    if (windowRevealed || !mainWindow || mainWindow.isDestroyed()) return;
    windowRevealed = true;
    mainWindow.maximize();
    mainWindow.show();

    // Defer non-critical background updater initialization until after first paint
    setTimeout(() => {
      if (!isShuttingDown) {
        ensureUpdater().startBackgroundPolling();
      }
    }, 1500);
  };

  mainWindow.once('ready-to-show', revealWindow);
  mainWindow.webContents.once('dom-ready', () => {
    setTimeout(revealWindow, 120);
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Auto-recover if renderer process ever crashes or hits a transient local load failure
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (!isShuttingDown && mainWindow && !mainWindow.isDestroyed() && details.reason !== 'clean-exit') {
      setTimeout(() => {
        if (!isShuttingDown && mainWindow && !mainWindow.isDestroyed()) {
          void mainWindow.loadURL(startUrl).catch(() => undefined);
        }
      }, 600);
    }
  });

  let loadRetryCount = 0;
  mainWindow.webContents.on('did-fail-load', (_event, errorCode, _desc, validatedURL) => {
    if (
      !isShuttingDown &&
      errorCode !== -3 &&
      validatedURL &&
      validatedURL.startsWith(startUrl) &&
      loadRetryCount < 3
    ) {
      loadRetryCount += 1;
      setTimeout(() => {
        if (!isShuttingDown && mainWindow && !mainWindow.isDestroyed()) {
          void mainWindow.loadURL(startUrl).catch(() => undefined);
        }
      }, 800 * loadRetryCount);
    }
  });

  await mainWindow.loadURL(startUrl);
}

async function cleanupResources() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  if (updater) {
    updater.stopBackgroundPolling();
  }
  if (staticServer) {
    try {
      await staticServer.close();
    } catch {
      // Ignore close error on exit
    }
    staticServer = null;
  }
}

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('before-quit', () => {
  if (updater && updater.hasPendingPortableInstall()) {
    updater.launchPortableSwapper({ relaunch: false });
  }
  void cleanupResources();
});

if (gotSingleInstanceLock) {
  app
    .whenReady()
    .then(async () => {
      registerIpcHandlers();
      // Check automatically for updates whenever the Windows PC wakes up from sleep
      try {
        powerMonitor.on('resume', () => {
          if (!isShuttingDown) {
            void ensureUpdater().checkForUpdates({ silent: true });
          }
        });
      } catch {
        // Non-fatal on restricted environments
      }
      // Open window immediately; configure menu & downloads right after launch begins
      const winPromise = createMainWindow();
      configureDownloads();
      buildAppMenu();
      await winPromise;
    })
    .catch((err) => {
      console.error('Error fatal al iniciar LA OBRERA POS:', err);
      dialog.showErrorBox(
        'Error al iniciar LA OBRERA POS',
        err instanceof Error ? err.message : String(err)
      );
      app.quit();
    });
}

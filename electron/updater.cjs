'use strict';

const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { app } = require('electron');
const { autoUpdater } = require('electron-updater');
const {
  normalizeUpdateUrl,
  compareSemver,
  extractReleaseNotesText,
  translateUpdaterError,
} = require('./updater-helpers.cjs');

const DEFAULT_CONFIG_PATH = path.join(__dirname, 'update-config.json');

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function getHttpClient(rawUrl) {
  const parsed = new URL(rawUrl);
  return parsed.protocol === 'http:' ? http : https;
}

function fetchJsonWithRedirects(rawUrl, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const client = getHttpClient(rawUrl);
    const req = client.get(
      rawUrl,
      {
        headers: {
          'User-Agent': 'LA-OBRERA-POS-Updater',
          'Cache-Control': 'no-cache',
        },
        timeout: 15000,
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, rawUrl).toString();
          resolve(fetchJsonWithRedirects(nextUrl, redirectsLeft - 1));
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`HTTP ${status} al consultar manifiesto de actualización.`));
          return;
        }
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve(parsed);
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('ETIMEDOUT'));
    });
    req.on('error', reject);
  });
}

function downloadFileWithSha512(rawUrl, destPath, onProgress, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const client = getHttpClient(rawUrl);
    const req = client.get(
      rawUrl,
      {
        headers: {
          'User-Agent': 'LA-OBRERA-POS-Updater',
        },
        timeout: 60000,
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
          res.resume();
          const nextUrl = new URL(res.headers.location, rawUrl).toString();
          resolve(downloadFileWithSha512(nextUrl, destPath, onProgress, redirectsLeft - 1));
          return;
        }
        if (status !== 200) {
          res.resume();
          reject(new Error(`HTTP ${status} al descargar actualización portable.`));
          return;
        }

        const total = Number(res.headers['content-length'] || 0);
        let transferred = 0;
        const startedAt = Date.now();
        const hash = crypto.createHash('sha512');
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        const outStream = fs.createWriteStream(destPath);

        res.on('data', (chunk) => {
          transferred += chunk.length;
          hash.update(chunk);
          if (typeof onProgress === 'function') {
            const elapsedSec = Math.max(0.1, (Date.now() - startedAt) / 1000);
            const percent = total > 0 ? Math.min(100, Math.round((transferred / total) * 1000) / 10) : 0;
            onProgress({
              percent,
              transferred,
              total,
              bytesPerSecond: Math.round(transferred / elapsedSec),
            });
          }
        });

        res.pipe(outStream);
        outStream.on('finish', () => {
          outStream.close(() => {
            resolve({
              sha512: hash.digest('base64'),
              size: transferred,
            });
          });
        });
        outStream.on('error', (err) => {
          fs.rmSync(destPath, { force: true });
          reject(err);
        });
        res.on('error', (err) => {
          outStream.destroy();
          fs.rmSync(destPath, { force: true });
          reject(err);
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('ETIMEDOUT'));
    });
    req.on('error', reject);
  });
}

class DesktopUpdater {
  constructor({ onBeforeQuitForInstall, broadcast }) {
    this.onBeforeQuitForInstall = onBeforeQuitForInstall;
    this.broadcast = broadcast;
    this.bundledConfig = readJsonSafe(DEFAULT_CONFIG_PATH, {
      updateUrl: '',
      autoCheckOnStartup: true,
      autoDownload: true,
      checkIntervalMinutes: 5,
    });
    this.portableExecutableFile = process.env.PORTABLE_EXECUTABLE_FILE || '';
    this.isPortable = Boolean(this.portableExecutableFile);
    this.portableDownloadedFile = null;
    this.portablePendingManifest = null;
    this.portableInstallScheduledOnQuit = false;
    this.isSilentCheck = false;
    this.isChecking = false;
    this.isDownloading = false;
    this.periodicTimer = null;
    this.startupTimer = null;

    const effectiveUrl = this.getEffectiveUrl();

    this.state = {
      currentVersion: app.getVersion(),
      isPackaged: app.isPackaged || process.env.OBRERA_FORCE_DEV_UPDATER === '1',
      mode: this.isPortable ? 'portable' : 'installed',
      autoDownload: true,
      status: effectiveUrl ? 'idle' : 'not-configured',
      availableVersion: null,
      releaseDate: null,
      releaseNotes: '',
      progress: null,
      errorMessage: null,
      lastCheckedAt: null,
    };

    if (!this.isPortable) {
      this.configureAutoUpdater();
    }
  }

  /**
   * Always uses the preconfigured built-in update channel (zero manual URL needed by users).
   * OBRERA_UPDATE_URL allows automated local E2E testing without modifying bundled config.
   */
  getEffectiveUrl() {
    if (process.env.OBRERA_UPDATE_URL) {
      const override = normalizeUpdateUrl(process.env.OBRERA_UPDATE_URL);
      if (override) return override;
    }
    const bundled = normalizeUpdateUrl(this.bundledConfig.updateUrl);
    return bundled || '';
  }

  emitState(patch) {
    this.state = { ...this.state, ...patch };
    this.broadcast('updater:status', this.state);
  }

  configureAutoUpdater() {
    // True zero-click automatic download & apply on exit (preserving all Firestore & local data)
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.allowDowngrade = false;
    autoUpdater.allowPrerelease = false;
    autoUpdater.logger = null;

    if (!app.isPackaged && process.env.OBRERA_FORCE_DEV_UPDATER === '1') {
      autoUpdater.forceDevUpdateConfig = true;
    }

    autoUpdater.on('checking-for-update', () => {
      this.isChecking = true;
      if (!this.isSilentCheck) {
        this.emitState({
          status: 'checking',
          errorMessage: null,
        });
      }
    });

    autoUpdater.on('update-available', (info) => {
      this.isChecking = false;
      this.isDownloading = true;
      this.emitState({
        status: 'downloading',
        availableVersion: info?.version || null,
        releaseDate: info?.releaseDate || null,
        releaseNotes: extractReleaseNotesText(info?.releaseNotes),
        progress: { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 },
        errorMessage: null,
        lastCheckedAt: Date.now(),
      });
    });

    autoUpdater.on('update-not-available', (info) => {
      this.isChecking = false;
      this.isDownloading = false;
      this.emitState({
        status: 'not-available',
        availableVersion: info?.version || app.getVersion(),
        progress: null,
        errorMessage: null,
        lastCheckedAt: Date.now(),
      });
    });

    autoUpdater.on('download-progress', (progressObj) => {
      this.isDownloading = true;
      this.emitState({
        status: 'downloading',
        errorMessage: null,
        progress: {
          percent: Math.min(100, Math.max(0, Math.round((progressObj.percent || 0) * 10) / 10)),
          bytesPerSecond: Number(progressObj.bytesPerSecond || 0),
          transferred: Number(progressObj.transferred || 0),
          total: Number(progressObj.total || 0),
        },
      });
    });

    autoUpdater.on('update-downloaded', (info) => {
      this.isDownloading = false;
      this.isChecking = false;
      this.emitState({
        status: 'downloaded',
        availableVersion: info?.version || this.state.availableVersion,
        releaseNotes: extractReleaseNotesText(info?.releaseNotes) || this.state.releaseNotes,
        progress: {
          percent: 100,
          bytesPerSecond: 0,
          transferred: this.state.progress?.total || 0,
          total: this.state.progress?.total || 0,
        },
        errorMessage: null,
      });
    });

    autoUpdater.on('error', (err) => {
      const wasSilent = this.isSilentCheck && !this.isDownloading;
      this.isChecking = false;
      this.isDownloading = false;
      this.isSilentCheck = false;

      if (wasSilent) {
        // Keep background startup/periodic failures silent so POS workflow is never interrupted
        this.emitState({
          status: 'idle',
          lastCheckedAt: Date.now(),
        });
        return;
      }

      this.emitState({
        status: 'error',
        errorMessage: translateUpdaterError(err),
        lastCheckedAt: Date.now(),
      });
    });
  }

  startBackgroundPolling() {
    this.stopBackgroundPolling();
    const url = this.getEffectiveUrl();
    if (!this.state.isPackaged || !url) return;

    if (this.bundledConfig.autoCheckOnStartup !== false) {
      this.startupTimer = setTimeout(() => {
        void this.checkForUpdates({ silent: true });
      }, 3000);
    }

    const minutes = Math.max(2, Number(this.bundledConfig.checkIntervalMinutes) || 5);
    this.periodicTimer = setInterval(() => {
      if (this.state.status !== 'downloading' && this.state.status !== 'downloaded') {
        void this.checkForUpdates({ silent: true });
      }
    }, minutes * 60 * 1000);
  }

  stopBackgroundPolling() {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.periodicTimer) {
      clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
  }

  getState() {
    return this.state;
  }

  async checkPortableForUpdates({ silent = false } = {}) {
    const baseUrl = this.getEffectiveUrl();
    if (!baseUrl) return this.state;

    this.isChecking = true;
    if (!silent) {
      this.emitState({ status: 'checking', errorMessage: null });
    }

    try {
      const manifestUrl = `${baseUrl}/portable-latest.json`;
      const manifest = await fetchJsonWithRedirects(manifestUrl);
      const remoteVersion = String(manifest?.version || '').trim();
      const fileName = String(manifest?.file || manifest?.path || '').trim();
      const expectedSha512 = String(manifest?.sha512 || '').trim();

      if (!remoteVersion || !fileName || !expectedSha512) {
        throw new Error('Manifiesto portable incompleto.');
      }

      if (compareSemver(remoteVersion, app.getVersion()) <= 0) {
        this.isChecking = false;
        this.emitState({
          status: 'not-available',
          availableVersion: remoteVersion,
          progress: null,
          errorMessage: null,
          lastCheckedAt: Date.now(),
        });
        return this.state;
      }

      this.portablePendingManifest = {
        version: remoteVersion,
        file: fileName,
        sha512: expectedSha512,
        size: Number(manifest?.size || 0),
        releaseDate: manifest?.releaseDate || null,
        releaseNotes: extractReleaseNotesText(manifest?.releaseNotes),
        downloadUrl: `${baseUrl}/${encodeURIComponent(fileName)}`,
      };

      this.isChecking = false;
      this.emitState({
        status: 'downloading',
        availableVersion: remoteVersion,
        releaseDate: this.portablePendingManifest.releaseDate,
        releaseNotes: this.portablePendingManifest.releaseNotes,
        progress: { percent: 0, bytesPerSecond: 0, transferred: 0, total: this.portablePendingManifest.size },
        errorMessage: null,
        lastCheckedAt: Date.now(),
      });

      await this.downloadPortableUpdate();
      return this.state;
    } catch (err) {
      this.isChecking = false;
      this.isDownloading = false;
      if (silent) {
        this.emitState({ status: 'idle', lastCheckedAt: Date.now() });
      } else {
        this.emitState({
          status: 'error',
          errorMessage: translateUpdaterError(err),
          lastCheckedAt: Date.now(),
        });
      }
      return this.state;
    }
  }

  async downloadPortableUpdate() {
    if (!this.portablePendingManifest) {
      return { ok: false, error: 'No hay actualización portable pendiente.' };
    }
    if (this.isDownloading) return { ok: true };

    this.isDownloading = true;
    const manifest = this.portablePendingManifest;
    const stagingDir = path.join(app.getPath('userData'), 'pending-update');
    const safeFileName = path.basename(manifest.file).replace(/[^a-zA-Z0-9._-]/g, '_');
    const targetFile = path.join(stagingDir, safeFileName);

    try {
      const result = await downloadFileWithSha512(manifest.downloadUrl, targetFile, (progress) => {
        this.emitState({
          status: 'downloading',
          progress,
          errorMessage: null,
        });
      });

      if (result.sha512 !== manifest.sha512) {
        fs.rmSync(targetFile, { force: true });
        throw new Error('sha512 checksum mismatch');
      }

      this.portableDownloadedFile = targetFile;
      this.isDownloading = false;
      this.emitState({
        status: 'downloaded',
        availableVersion: manifest.version,
        progress: {
          percent: 100,
          bytesPerSecond: 0,
          transferred: result.size,
          total: result.size,
        },
        errorMessage: null,
      });
      return { ok: true };
    } catch (err) {
      this.isDownloading = false;
      const msg = translateUpdaterError(err);
      this.emitState({ status: 'error', errorMessage: msg });
      return { ok: false, error: msg };
    }
  }

  launchPortableSwapper({ relaunch = true } = {}) {
    if (!this.portableDownloadedFile || !fs.existsSync(this.portableDownloadedFile)) {
      return false;
    }
    if (!this.portableExecutableFile) return false;
    if (this.portableInstallScheduledOnQuit) return true;
    this.portableInstallScheduledOnQuit = true;

    const stagingDir = path.dirname(this.portableDownloadedFile);
    const scriptPath = path.join(stagingDir, 'apply-portable-update.ps1');
    const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

    const psScript = [
      `$pidToWait = ${process.pid}`,
      `$src = ${psQuote(this.portableDownloadedFile)}`,
      `$dst = ${psQuote(this.portableExecutableFile)}`,
      `$bak = "$dst.bak"`,
      `for ($i = 0; $i -lt 80; $i++) {`,
      `  if (-not (Get-Process -Id $pidToWait -ErrorAction SilentlyContinue)) { break }`,
      `  Start-Sleep -Milliseconds 250`,
      `}`,
      `Start-Sleep -Milliseconds 400`,
      `$replaced = $false`,
      `for ($attempt = 0; $attempt -lt 15; $attempt++) {`,
      `  try {`,
      `    if (Test-Path $dst) { Copy-Item -Path $dst -Destination $bak -Force -ErrorAction SilentlyContinue }`,
      `    Copy-Item -Path $src -Destination $dst -Force`,
      `    $replaced = $true`,
      `    break`,
      `  } catch {`,
      `    Start-Sleep -Milliseconds 400`,
      `  }`,
      `}`,
      `if ($replaced) {`,
      `  Remove-Item -Path $bak -Force -ErrorAction SilentlyContinue`,
      `  Remove-Item -Path $src -Force -ErrorAction SilentlyContinue`,
      relaunch ? `  Start-Process -FilePath $dst` : '',
      `}`,
      `Remove-Item -Path $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue`,
    ]
      .filter(Boolean)
      .join('\r\n');

    fs.writeFileSync(scriptPath, psScript, 'utf8');
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      }
    );
    child.unref();
    return true;
  }

  hasPendingPortableInstall() {
    return Boolean(
      this.isPortable &&
        this.state.status === 'downloaded' &&
        this.portableDownloadedFile &&
        fs.existsSync(this.portableDownloadedFile)
    );
  }

  async checkForUpdates({ silent = false } = {}) {
    if (this.isChecking || this.isDownloading || this.state.status === 'downloaded') {
      return this.state;
    }

    const url = this.getEffectiveUrl();
    if (!url) {
      this.emitState({
        status: 'not-configured',
        errorMessage: null,
      });
      return this.state;
    }

    if (!this.state.isPackaged) {
      if (!silent) {
        this.emitState({
          status: 'idle',
          errorMessage:
            'Modo desarrollo activo. Las actualizaciones automáticas funcionan en la aplicación instalada o portable (.exe).',
        });
      }
      return this.state;
    }

    if (this.isPortable) {
      return this.checkPortableForUpdates({ silent });
    }

    this.isSilentCheck = silent;
    try {
      autoUpdater.setFeedURL({
        provider: 'generic',
        url,
      });
      await autoUpdater.checkForUpdates();
    } catch (err) {
      this.isChecking = false;
      this.isDownloading = false;
      if (!silent) {
        this.emitState({
          status: 'error',
          errorMessage: translateUpdaterError(err),
          lastCheckedAt: Date.now(),
        });
      } else {
        this.emitState({
          status: 'idle',
          lastCheckedAt: Date.now(),
        });
      }
    } finally {
      this.isSilentCheck = false;
    }

    return this.state;
  }

  async downloadUpdate() {
    if (this.isDownloading || this.state.status === 'downloaded') {
      return { ok: true };
    }
    if (this.isPortable) {
      if (this.portablePendingManifest) {
        return this.downloadPortableUpdate();
      }
      await this.checkPortableForUpdates({ silent: false });
      return { ok: this.state.status === 'downloaded' || this.state.status === 'downloading' };
    }
    if (this.state.status !== 'available' && this.state.status !== 'error') {
      await this.checkForUpdates({ silent: false });
      return { ok: true };
    }
    this.isSilentCheck = false;
    this.isDownloading = true;
    this.emitState({
      status: 'downloading',
      errorMessage: null,
      progress: { percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 },
    });

    try {
      await autoUpdater.downloadUpdate();
      return { ok: true };
    } catch (err) {
      this.isDownloading = false;
      const msg = translateUpdaterError(err);
      this.emitState({ status: 'error', errorMessage: msg });
      return { ok: false, error: msg };
    }
  }

  async installUpdate() {
    if (this.state.status !== 'downloaded') {
      return { ok: false, error: 'La actualización todavía se está descargando.' };
    }
    this.stopBackgroundPolling();
    if (typeof this.onBeforeQuitForInstall === 'function') {
      try {
        await this.onBeforeQuitForInstall();
      } catch {
        // Continue with installation even if cleanup throws
      }
    }

    if (this.isPortable) {
      const launched = this.launchPortableSwapper({ relaunch: true });
      if (!launched) {
        return { ok: false, error: 'No se pudo iniciar la actualización automática portable.' };
      }
      setImmediate(() => {
        app.quit();
      });
      return { ok: true };
    }

    // isSilent = true (zero wizard prompts, automatic apply), isForceRunAfter = true (auto-restarts POS)
    setImmediate(() => {
      autoUpdater.quitAndInstall(true, true);
    });
    return { ok: true };
  }
}

module.exports = { DesktopUpdater, normalizeUpdateUrl, compareSemver, translateUpdaterError };

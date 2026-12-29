const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const { spawn } = require('child_process');
const path = require('path');

let mainWindow = null;
let serverProcess = null;
let serverOrigin = '';
let autoUpdater = null;

function sendUpdateStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:update-status', payload);
  }
}

function isSafeExternalUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function stopLocalServer() {
  if (serverProcess && !serverProcess.killed) {
    try {
      serverProcess.kill('SIGTERM');
    } catch {
      // ignore termination errors
    }
    serverProcess = null;
  }
}

function startLocalServer() {
  return new Promise((resolve, reject) => {
    const appPath = app.getAppPath();
    const serverEntry = path.join(appPath, 'dist', 'server.cjs');
    const distDir = path.join(appPath, 'dist');

    let settled = false;
    const child = spawn(process.execPath, [serverEntry], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        ELECTRON_MODE: '1',
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: '0',
        STATIC_DIST_DIR: distDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    serverProcess = child;

    const startupTimer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('Local backend server timed out during startup.'));
      }
    }, 15000);

    let stdoutBuffer = '';
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk.toString('utf8');
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() || '';
      for (const line of lines) {
        const match = line.match(/^READY_PORT:(\d+)$/);
        if (match && !settled) {
          settled = true;
          clearTimeout(startupTimer);
          resolve(Number(match[1]));
          return;
        }
      }
    });

    let stderrBuffer = '';
    child.stderr.on('data', (chunk) => {
      stderrBuffer += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(startupTimer);
        reject(err);
      }
    });

    child.on('exit', (code) => {
      if (!settled) {
        settled = true;
        clearTimeout(startupTimer);
        reject(new Error(`Local server exited unexpectedly (code ${code}): ${stderrBuffer.trim()}`));
      }
    });
  });
}

function setupAutoUpdater() {
  if (!app.isPackaged) {
    return;
  }

  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (err) {
    console.warn('electron-updater unavailable:', err && err.message ? err.message : err);
    return;
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => {
    sendUpdateStatus({ status: 'checking' });
  });

  autoUpdater.on('update-available', (info) => {
    sendUpdateStatus({
      status: 'available',
      version: info && info.version ? info.version : '',
    });
  });

  autoUpdater.on('update-not-available', (info) => {
    sendUpdateStatus({
      status: 'not-available',
      version: info && info.version ? info.version : app.getVersion(),
    });
  });

  autoUpdater.on('download-progress', (progress) => {
    sendUpdateStatus({
      status: 'downloading',
      percent: Math.round(progress && progress.percent ? progress.percent : 0),
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    sendUpdateStatus({
      status: 'downloaded',
      version: info && info.version ? info.version : '',
    });
  });

  autoUpdater.on('error', (err) => {
    sendUpdateStatus({
      status: 'error',
      message: err && err.message ? err.message : 'Update check failed.',
    });
  });

  // Silent startup check after UI loads
  setTimeout(() => {
    autoUpdater.checkForUpdates().catch(() => {});
  }, 4000);
}

function createWindow(port) {
  serverOrigin = `http://127.0.0.1:${port}`;

  mainWindow = new BrowserWindow({
    width: 1320,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: `Pro PDF Data Extractor v${app.getVersion()}`,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow) mainWindow.show();
  });

  // Open external http/https links in the system browser, block unsafe schemes
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      shell.openExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(serverOrigin)) {
      event.preventDefault();
      if (isSafeExternalUrl(url)) {
        shell.openExternal(url).catch(() => {});
      }
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  mainWindow.loadURL(serverOrigin);
}

// IPC handlers for Desktop version & updater controls
ipcMain.handle('desktop:get-version', () => app.getVersion());

ipcMain.handle('desktop:check-for-updates', async () => {
  if (!app.isPackaged || !autoUpdater) {
    return { status: 'dev-mode', version: app.getVersion() };
  }
  try {
    const result = await autoUpdater.checkForUpdates();
    return { status: 'ok', version: result?.updateInfo?.version || app.getVersion() };
  } catch (err) {
    return { status: 'error', message: err && err.message ? err.message : 'Failed to check updates.' };
  }
});

ipcMain.handle('desktop:download-update', async () => {
  if (!app.isPackaged || !autoUpdater) return { status: 'dev-mode' };
  try {
    await autoUpdater.downloadUpdate();
    return { status: 'ok' };
  } catch (err) {
    return { status: 'error', message: err && err.message ? err.message : 'Download failed.' };
  }
});

ipcMain.handle('desktop:install-update', () => {
  if (!app.isPackaged || !autoUpdater) return false;
  stopLocalServer();
  autoUpdater.quitAndInstall(false, true);
  return true;
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    try {
      const port = await startLocalServer();
      createWindow(port);
      setupAutoUpdater();
    } catch (err) {
      dialog.showErrorBox(
        'Startup Error',
        err && err.message ? err.message : 'Failed to start the local PDF engine.'
      );
      stopLocalServer();
      app.quit();
    }
  });
}

app.on('before-quit', () => {
  stopLocalServer();
});

app.on('window-all-closed', () => {
  stopLocalServer();
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

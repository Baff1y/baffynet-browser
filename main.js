const { app, BrowserWindow, Menu, ipcMain, session, shell, dialog, globalShortcut } = require('electron');
const path = require('path');
const os = require('os');
const { pathToFileURL } = require('url');
const fs = require('fs');
const fsPromises = require('fs').promises;
const { clampProgress, calculateDownloadSpeed } = require('./download-utils');
const { createPasscodeRecord, isValidPasscode, isValidPasscodeRecord, verifyPasscode } = require('./passcode-utils');
const {
  createPermissionDecision,
  getRememberedPermission,
  loadRememberedPermissions,
  permissionKey
} = require('./permission-utils');

if (process.platform === 'win32') {
  app.setAppUserModelId('com.baffynet.browser');
}

let mainWindow;
let extensions = [];
const activeDownloads = new Map();
const downloadSessions = new WeakSet();
let deeplinkingUrl = null;
let historyEnabled = true;
let browsingHistory = [];
let keybindsFile;
let blocklistFile;
let passcodeFile;
let sitePermissionsFile;
let isolatedSession;
const permissionSessions = new WeakSet();
let savedSitePermissions = new Map();
let sitePermissionWriteQueue = Promise.resolve();
let passcodeRecord = null;
let browserUnlocked = false;
let failedPasscodeAttempts = 0;
let passcodeRetryAfter = 0;

function isMainRenderer(event) {
  return mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents;
}

async function loadPasscode() {
  try {
    const contents = await fsPromises.readFile(passcodeFile, 'utf8');
    const record = JSON.parse(contents);
    if (!isValidPasscodeRecord(record)) {
      throw new Error('PassCode file has an invalid format');
    }
    passcodeRecord = record;
  } catch (error) {
    if (error.code === 'ENOENT') {
      passcodeRecord = null;
      browserUnlocked = true;
      return;
    }
    throw error;
  }
  browserUnlocked = false;
}

ipcMain.handle('get-passcode-status', (event) => {
  if (!isMainRenderer(event)) throw new Error('Unauthorized PassCode status request');
  return { enabled: !!passcodeRecord, locked: !!passcodeRecord && !browserUnlocked };
});

ipcMain.handle('unlock-passcode', async (event, passcode) => {
  if (!isMainRenderer(event)) throw new Error('Unauthorized PassCode unlock request');
  if (!passcodeRecord) {
    browserUnlocked = true;
    return { ok: true };
  }
  if (Date.now() < passcodeRetryAfter) {
    return { ok: false, error: 'Too many attempts. Try again in a moment.' };
  }
  if (!isValidPasscode(passcode)) {
    return { ok: false, error: 'Enter a valid PIN.' };
  }

  if (!await verifyPasscode(passcode, passcodeRecord)) {
    failedPasscodeAttempts += 1;
    if (failedPasscodeAttempts >= 5) {
      failedPasscodeAttempts = 0;
      passcodeRetryAfter = Date.now() + 30000;
    }
    return { ok: false, error: 'Incorrect PIN.' };
  }

  failedPasscodeAttempts = 0;
  passcodeRetryAfter = 0;
  browserUnlocked = true;
  return { ok: true };
});

ipcMain.handle('set-passcode', async (event, passcode) => {
  if (!isMainRenderer(event) || !browserUnlocked) throw new Error('PassCode settings are locked');
  if (!isValidPasscode(passcode)) return { ok: false, error: 'PIN must be 4 to 12 digits.' };

  const record = await createPasscodeRecord(passcode);
  await fsPromises.writeFile(passcodeFile, JSON.stringify(record), { encoding: 'utf8', mode: 0o600 });
  passcodeRecord = record;
  return { ok: true };
});

ipcMain.handle('remove-passcode', async (event) => {
  if (!isMainRenderer(event) || !browserUnlocked) throw new Error('PassCode settings are locked');
  if (!passcodeRecord) return { ok: true };
  await fsPromises.unlink(passcodeFile);
  passcodeRecord = null;
  return { ok: true };
});

function getPermissionOrigin(webContents, details, requestingOrigin) {
  const candidates = [details?.requestingUrl, requestingOrigin, webContents?.getURL?.()];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      return new URL(candidate).origin;
    } catch (error) {
      continue;
    }
  }
  return 'unknown';
}

async function loadSitePermissions() {
  try {
    const contents = await fsPromises.readFile(sitePermissionsFile, 'utf8');
    savedSitePermissions = loadRememberedPermissions(JSON.parse(contents));
  } catch (error) {
    if (error.code === 'ENOENT') {
      savedSitePermissions = new Map();
      return;
    }
    savedSitePermissions = new Map();
    console.error('Could not load saved site permissions:', error);
  }
}

async function saveSitePermission(origin, permission, allow, devices, mediaTypes) {
  const key = permissionKey(origin, permission);
  const rule = createPermissionDecision(origin, permission, allow, devices, mediaTypes);
  if (!key || !rule) return false;
  if (!sitePermissionsFile) throw new Error('Site permission storage is not initialized');

  const operation = sitePermissionWriteQueue.then(async () => {
    const updatedPermissions = new Map(savedSitePermissions);
    updatedPermissions.set(key, rule);
    await fsPromises.writeFile(
      sitePermissionsFile,
      JSON.stringify(Object.fromEntries(updatedPermissions), null, 2),
      { encoding: 'utf8', mode: 0o600 }
    );
    savedSitePermissions = updatedPermissions;
    return true;
  });
  sitePermissionWriteQueue = operation.catch(() => {});
  return operation;
}

async function clearSitePermissions() {
  if (!sitePermissionsFile) throw new Error('Site permission storage is not initialized');
  const operation = sitePermissionWriteQueue.then(async () => {
    await fsPromises.writeFile(sitePermissionsFile, '{}', { encoding: 'utf8', mode: 0o600 });
    savedSitePermissions = new Map();
  });
  sitePermissionWriteQueue = operation.catch(() => {});
  return operation;
}

function attachPermissionHandlers(browserSession) {
  if (permissionSessions.has(browserSession)) return;
  permissionSessions.add(browserSession);

  browserSession.setPermissionRequestHandler((webContents, permission, callback, details = {}) => {
    if (mainWindow && !mainWindow.isDestroyed() && webContents === mainWindow.webContents && permission === 'media') {
      callback(true);
      return;
    }

    if (!['media', 'geolocation'].includes(permission)) {
      callback(false);
      return;
    }

    const origin = getPermissionOrigin(webContents, details);
    if (!mainWindow || mainWindow.isDestroyed()) {
      callback(false);
      return;
    }

    const mediaTypes = Array.isArray(details.mediaTypes) ? details.mediaTypes : [];
    const rememberedPermission = getRememberedPermission(savedSitePermissions, origin, permission, mediaTypes);
    if (rememberedPermission) {
      if (rememberedPermission.allow && permission === 'media' && !webContents.isDestroyed()) {
        webContents.send('media-device-preferences', {
          ...rememberedPermission.devices,
          allowCamera: rememberedPermission.allowedMediaTypes.includes('video'),
          allowMicrophone: rememberedPermission.allowedMediaTypes.includes('audio')
        });
      }
      callback(rememberedPermission.allow);
      return;
    }

    const requestId = `${Date.now()}-${Math.random()}`;
    mainWindow.webContents.send('permission-request', {
      requestId,
      permission,
      origin,
      mediaTypes
    });

    let completed = false;
    const finish = (allowed, devices) => {
      if (completed) return;
      completed = true;
      clearTimeout(timeout);
      ipcMain.removeListener('permission-response', responseHandler);
      if (allowed && permission === 'media' && devices && !webContents.isDestroyed()) {
        webContents.send('media-device-preferences', devices);
      }
      callback(!!allowed);
    };

    const timeout = setTimeout(() => {
      finish(false);
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('permission-request-cancelled', requestId);
      }
    }, 30000);
    let responding = false;
    const responseHandler = async (event, response) => {
      if (!mainWindow || mainWindow.isDestroyed() || completed || responding ||
          event.sender !== mainWindow.webContents || response?.requestId !== requestId) return;
      responding = true;
      clearTimeout(timeout);
      if (response.remember === true) {
        try {
          const saved = await saveSitePermission(origin, permission, response.allow, response.devices, mediaTypes);
          if (!saved && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('permission-remember-failed', { requestId });
          }
        } catch (error) {
          console.error('Could not save trusted site permission:', error);
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('permission-remember-failed', { requestId });
          }
        }
      }
      finish(response.allow, response.devices);
    };
    ipcMain.on('permission-response', responseHandler);
  });
}

function addToHistory(url, title) {
  if (!historyEnabled || !url || url.startsWith('javascript:') || url.startsWith('about:') || url.startsWith('data:')) return;
  const entry = { url, title: title || url, time: Date.now() };
  browsingHistory = browsingHistory.filter(h => h.url !== url);
  browsingHistory.unshift(entry);
  if (browsingHistory.length > 500) browsingHistory = browsingHistory.slice(0, 500);
  if (mainWindow && mainWindow.webContents) mainWindow.webContents.send('history-updated', browsingHistory);
}

function attachDownloadHandler(downloadSession) {
  if (downloadSessions.has(downloadSession)) return;
  downloadSessions.add(downloadSession);

  downloadSession.on('will-download', (event, item) => {
    const downloadId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const filename = path.basename(item.getFilename());
    const filePath = path.join(app.getPath('downloads'), filename);
    const startTime = Date.now();

    item.setSavePath(filePath);
    activeDownloads.set(downloadId, { item, startTime, filePath });
    mainWindow?.webContents.send('download-started', {
      id: downloadId,
      filename,
      startTime
    });

    item.on('updated', (event, state) => {
      if (state !== 'progressing' || !mainWindow || mainWindow.isDestroyed()) return;

      const receivedBytes = Number(item.getReceivedBytes()) || 0;
      const totalBytes = Number(item.getTotalBytes()) || 0;
      mainWindow.webContents.send('download-progress', {
        id: downloadId,
        progress: clampProgress(receivedBytes, totalBytes),
        received: receivedBytes,
        total: totalBytes,
        filename,
        startTime,
        speed: calculateDownloadSpeed(receivedBytes, startTime)
      });
    });

    item.once('done', (event, state) => {
      const payload = { id: downloadId, filename, startTime };
      if (state === 'completed') {
        mainWindow?.webContents.send('download-complete', {
          ...payload,
          path: item.getSavePath()
        });
      } else {
        mainWindow?.webContents.send('download-error', {
          ...payload,
          error: state === 'cancelled' ? 'Загрузка отменена' : 'Загрузка прервана'
        });
      }
      activeDownloads.delete(downloadId);
    });
  });
}

// Обработка single-instance и deep links (Windows): если приложение уже запущено,
// вторичный инстанс передаёт URL в основной процесс через событие 'second-instance'.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (event, argv) => {
    // На Windows protocol URL обычно приходит в argv при запуске второго инстанса
    if (process.platform === 'win32') {
      const url = argv.find(a => /^https?:\/\//i.test(a) || /^baffynet:\/\//i.test(a));
      if (url) {
        if (mainWindow) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.focus();
          mainWindow.webContents.send('create-new-tab', url);
        } else {
          deeplinkingUrl = url;
        }
      }
    }
  });
}

// На Windows первый инстанс может получить URL в process.argv при запуске через протокол
if (process.platform === 'win32') {
  const urlArg = process.argv.find(a => /^https?:\/\//i.test(a) || /^baffynet:\/\//i.test(a));
  if (urlArg) deeplinkingUrl = urlArg;
}

// Регистрация приложения как обработчика http/https-протоколов.
function registerHttpProtocolHandlers() {
  try {
    // На Windows при запуске из IDE нужно передать argv[1]
    if (process.platform === 'win32' && process.defaultApp) {
      if (process.argv.length >= 2) {
        const appArg = path.resolve(process.argv[1]);
        app.setAsDefaultProtocolClient('http', process.execPath, [appArg]);
        app.setAsDefaultProtocolClient('https', process.execPath, [appArg]);
      }
    } else {
      // Обычная регистрация (работает в установленных приложениях)
      app.setAsDefaultProtocolClient('http');
      app.setAsDefaultProtocolClient('https');
    }
  } catch (err) {
    console.error('Cannot regester url:', err);
  }
}

// Перехватываем попытки Open новое окно из любого webContents (включая webview)
// и перенаправляем их в основное окно как создание новой вкладки.
// Это предотвращает создание отдельного BrowserWindow для target="_blank" из webview.
const setupGlobalWindowOpenHandler = () => {
  const { app } = require('electron')
  app.on('web-contents-created', (event, contents) => {
    try {
      attachDownloadHandler(contents.session);
      attachPermissionHandlers(contents.session);

      // Применяем обработчик для всех типов webContents — мы будем перенаправлять
      // запросы на открытие окон в `mainWindow`.
      contents.setWindowOpenHandler(({ url }) => {
        try {
          if (mainWindow && url && !url.startsWith('javascript:') && !url.startsWith('about:')) {
            if (!/^https?:\/\//i.test(url)) {
              mainWindow.webContents.send('app-launch-request', url);
              return { action: 'deny' };
            }
            mainWindow.webContents.send('create-new-tab', url)
            return { action: 'deny' }
          }
        } catch (err) {
          console.error('error:(', err)
        }
        return { action: 'deny' }
      })

      contents.on('will-navigate', (event, url) => {
        if (url && !/^https?:\/\//i.test(url) && !url.startsWith('file:')) {
          event.preventDefault();
          mainWindow?.webContents.send('app-launch-request', url);
        }
      });
      
      // Track page navigation for history
      contents.on('did-finish-load', () => {
        if (contents.session && typeof contents.session.isPersistent === 'function' && !contents.session.isPersistent()) return;
        const url = contents.getURL();
        const title = contents.getTitle();
        addToHistory(url, title);
      });

      // Allow websites using the Fullscreen API to use the whole browser window.
      contents.on('enter-html-full-screen', () => {
        setWebsiteFullscreen(true);
      });

      contents.on('leave-html-full-screen', () => {
        setWebsiteFullscreen(false);
      });
    } catch (err) {
      // В некоторых старых/специальных webContents метод может отсутствовать
    }
  })
}

function setWebsiteFullscreen(isFullscreen) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isFullScreen() !== isFullscreen) mainWindow.setFullScreen(isFullscreen);
  mainWindow.webContents.send('website-fullscreen', isFullscreen);
}


function toggleFullscreen() {
  if (!mainWindow) return;
  mainWindow.setFullScreen(!mainWindow.isFullScreen());
}

function createWindow() {
  const windowIcon = process.platform === 'win32'
    ? path.join(__dirname, 'public', 'icon.ico')
    : process.platform === 'darwin'
      ? path.join(__dirname, 'public', 'icon.icns')
      : path.join(__dirname, 'public', 'logo.png');

  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    frame: false,
    fullscreenable: true,
    icon: windowIcon,
    autoHideMenuBar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webviewTag: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  mainWindow.loadFile('public/index.html');
  mainWindow.on('maximize', () => mainWindow.webContents.send('window-maximized', true));
  mainWindow.on('unmaximize', () => mainWindow.webContents.send('window-maximized', false));
  mainWindow.on('enter-full-screen', () => {
    mainWindow.webContents.send('website-fullscreen', true);
  });
  mainWindow.on('leave-full-screen', () => {
    mainWindow.webContents.send('website-fullscreen', false);
  });
  loadExtensions();

  // Если приложение было запущено с URL (deep link), откроем его в новой вкладке
  if (deeplinkingUrl) {
    mainWindow.webContents.once('did-finish-load', () => {
      mainWindow.webContents.send('create-new-tab', deeplinkingUrl);
      deeplinkingUrl = null;
    });
  }

  app.whenReady().then(() => {
    globalShortcut.register('CommandOrControl+K', () => {
      mainWindow.webContents.send('con');
      mainWindow.focus();
    });

    globalShortcut.register('F11', () => {
      toggleFullscreen();
    });

    globalShortcut.register('Alt+Enter', () => {
      toggleFullscreen();
    });
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (!/^https?:\/\//i.test(url)) {
      mainWindow.webContents.send('app-launch-request', url);
      return { action: 'deny' };
    }
    mainWindow.webContents.send('create-new-tab', url);
    return { action: 'deny' };
  });

  ipcMain.handle('cancel-download', (event, downloadId) => {
    const download = activeDownloads.get(String(downloadId));
    if (!download) return false;

    try {
      download.item.cancel();
      return true;
    } catch (error) {
      console.error('cancel-download error', error);
      return false;
    }
  });

  // Exposed helpers for renderer to check or request permission programmatically
  ipcMain.handle('check-permission', (event, tabId, permissionType, origin) => {
    if (!isMainRenderer(event)) throw new Error('Unauthorized permission check');
    return getRememberedPermission(savedSitePermissions, origin, permissionType, [])?.allow === true;
  });

  ipcMain.handle('clear-site-permissions', async (event) => {
    if (!isMainRenderer(event)) throw new Error('Unauthorized site permission reset');
    await clearSitePermissions();
    return true;
  });

  ipcMain.handle('get-local-ip-addresses', (event) => {
    if (!isMainRenderer(event)) throw new Error('Unauthorized local network information request');
    const addresses = Object.values(os.networkInterfaces())
      .flatMap(interfaces => interfaces || [])
      .filter(address => !address.internal && (address.family === 'IPv4' || address.family === 4))
      .map(address => address.address);
    return Array.from(new Set(addresses));
  });

  ipcMain.handle('request-permission', async (event, tabId, permissionType, origin, force = false) => {
    if (!isMainRenderer(event)) throw new Error('Unauthorized permission request');
    const originHost = origin || 'unknown';
    const mediaTypes = permissionType === 'media' ? ['audio', 'video'] : [];
    const rememberedPermission = getRememberedPermission(savedSitePermissions, originHost, permissionType, mediaTypes);
    if (!force && rememberedPermission) return rememberedPermission.allow;
    if (!mainWindow || mainWindow.isDestroyed()) return false;

    return new Promise((resolve) => {
      const requestId = `${Date.now()}-${Math.random()}`;
      let settled = false;
      const cleanup = () => {
        clearTimeout(timeout);
        ipcMain.removeListener('permission-response', responseHandler);
      };
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(false);
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('permission-request-cancelled', requestId);
        }
      }, 30000);

      const responseHandler = async (responseEvent, response) => {
        if (settled || !mainWindow || mainWindow.isDestroyed() ||
            responseEvent.sender !== mainWindow.webContents || response?.requestId !== requestId) return;
        settled = true;
        cleanup();
        if (response.remember === true) {
          try {
            const saved = await saveSitePermission(originHost, permissionType, response.allow, response.devices, mediaTypes);
            if (!saved && mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('permission-remember-failed', { requestId });
            }
          } catch (error) {
            console.error('Could not save trusted site permission:', error);
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('permission-remember-failed', { requestId });
            }
          }
        }
        if (permissionType === 'media' && response.devices && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('media-device-preferences', response.devices);
        }
        resolve(!!response.allow);
      };

      ipcMain.on('permission-response', responseHandler);
      mainWindow.webContents.send('permission-request', {
        requestId,
        permission: permissionType,
        origin: originHost,
        mediaTypes
      });
    });
  });

  mainWindow.webContents.on('before-input-event', (event, input) => {
    const key = input.key.toLowerCase();
    if (input.control && !input.shift && key === 'y') {
      event.preventDefault();
      if (browserUnlocked) mainWindow.webContents.send('open-passcode-system');
      return;
    }
    if (passcodeRecord && !browserUnlocked) {
      if (input.control || input.meta || input.alt) event.preventDefault();
      return;
    }
    const keybinds = getKeybinds();

    for (const [name, binding] of Object.entries(keybinds)) {
      if (input.control === binding.ctrl && input.shift === binding.shift && key === binding.key) {
        event.preventDefault();
        handleKeybindsAction(binding.action);
        return;
      }
    }
  });

  function handleKeybindsAction(action) {
    switch (action) {
      case 'open-help':
        mainWindow.webContents.send('open-hotkeys-menu');
        break;
      case 'toggle-theme':
        mainWindow.webContents.send('toggle-theme');
        break;
      case 'toggle-history':
        mainWindow.webContents.send('toggle-history');
        break;
      case 'open-history':
        mainWindow.webContents.send('open-history');
        break;
      case 'open-devtools':
        mainWindow.webContents.send('show-devtools');
        break;
      case 'open-homepage':
        mainWindow.webContents.send('open-url-prompt');
        break;
      case 'open-search':
        mainWindow.webContents.send('open-search-engine-prompt');
        break;
      case 'open-privacy':
        shell.openPath('C:/Program Files/BaffyNet/PrivacyNet.exe')
          .then(result => { if (result) console.error('error while opening:', result); });
        break;
      case 'private-tab':
        mainWindow.webContents.send('create-private-tab');
        break;
      case 'set-default':
        mainWindow.webContents.send('create-new-tab', 'https://baffynet.rf.gd/test.html');
        break;
      case 'open-addons':
        mainWindow.webContents.send('create-new-tab', 'https://baffynet.rf.gd/shop.html');
        break;
      case 'open-blocker':
        mainWindow.webContents.send('open-blocker');
        break;
      case 'open-request-inspector':
        mainWindow.webContents.send('open-request-inspector');
        break;
      case 'open-split-view':
        mainWindow.webContents.send('open-split-view');
        break;
      case 'open-tabs':
        mainWindow.webContents.send('con');
        break;
      case 'open-keybinds':
        mainWindow.webContents.send('open-hotkeys-menu');
        break;
      case 'rename-keybinds':
        mainWindow.webContents.send('rename-keybinds');
        break;
      case 'new-tab':
        mainWindow.webContents.send('create-new-tab');
        break;
      case 'close-tab':
        mainWindow.webContents.send('close-current-tab');
        break;
      case 'undo-action':
        mainWindow.webContents.send('undo-action');
        break;
      case 'switch-tab-0':
      case 'switch-tab-1':
      case 'switch-tab-2':
      case 'switch-tab-3':
      case 'switch-tab-4':
      case 'switch-tab-5':
      case 'switch-tab-6':
      case 'switch-tab-7':
      case 'switch-tab-8':
      case 'switch-tab-9':
        const tabIndex = parseInt(action.replace('switch-tab-', ''));
        mainWindow.webContents.send('switch-to-tab', tabIndex);
        break;
    }
  }

  Menu.setApplicationMenu(null);
}

// Регистрируем обработчики протоколов http/https для системы
registerHttpProtocolHandlers()

app.on('open-url', (event, url) => {
  event.preventDefault();
  if (mainWindow) {
    mainWindow.webContents.send('create-new-tab', url);
  } else {
    deeplinkingUrl = url;
  }
});

// Настроим глобальный перехват открытия окон перед созданием окна
setupGlobalWindowOpenHandler()

async function loadExtensions() {
  try {
    const extensionsPath = 'C:\\Program Files\\BaffyNet\\Addons';
    try {
      await fsPromises.access(extensionsPath);
    } catch {
      await fsPromises.mkdir(extensionsPath, { recursive: true });
    }

    const items = await fsPromises.readdir(extensionsPath, { withFileTypes: true });
    extensions = [];

    for (const item of items) {
      if (item.isDirectory()) {
        const manifestPath = path.join(extensionsPath, item.name, 'manifest.json');
        try {
          const manifestData = await fsPromises.readFile(manifestPath, 'utf8');
          const manifest = JSON.parse(manifestData);
          extensions.push({
            id: item.name,
            name: manifest.name || item.name,
            version: manifest.version || '1.0',
            description: manifest.description || '',
            popup: manifest.action?.default_popup || manifest.browser_action?.default_popup,
            path: path.join(extensionsPath, item.name)
          });
        } catch (error) {
          console.error(`addons loading error${item.name}:`, error);
        }
      }
    }

    mainWindow.webContents.send('extensions-loaded', extensions);
  } catch (error) {
    console.error('addons error:', error);
  }
}

app.whenReady().then(async () => {
  passcodeFile = path.join(app.getPath('userData'), 'passcode.json');
  sitePermissionsFile = path.join(app.getPath('userData'), 'site-permissions.json');
  await loadPasscode();
  await loadSitePermissions();
  isolatedSession = session.fromPartition('persist:baffynet', { cache: true });
  attachPermissionHandlers(session.defaultSession);
  attachPermissionHandlers(isolatedSession);
  createWindow();
}).catch((error) => {
  console.error('PassCode initialization error:', error);
  app.quit();
});

ipcMain.on('open-extensions-folder', async () => {
  const extensionsPath = 'C:\\Program Files\\BaffyNet\\Addons';
  try {
    await shell.openPath(extensionsPath);
  } catch (error) {
    console.error('error while opening folder:', error);
  }
});

ipcMain.on('show-extension-popup', (event, extensionId) => {
  const extension = extensions.find(ext => ext.id === extensionId);
  if (extension && extension.popup) {
    mainWindow.webContents.send('open-extension-popup', {
      id: extension.id,
      name: extension.name,
      popupUrl: `file://${path.join(extension.path, extension.popup)}`
    });
  }
});

ipcMain.on('reload-extensions', () => {
  loadExtensions();
});

ipcMain.on('create-new-tab', (event, url = pathToFileURL(path.join(__dirname, 'public', 'homepage.html')).href) => {
  mainWindow.webContents.send('create-new-tab', url);
});

ipcMain.on('close-current-tab', () => {
  mainWindow.webContents.send('close-current-tab');
});

ipcMain.on('show-devtools', () => {
  mainWindow.webContents.send('show-devtools');
});

ipcMain.on('open-url-prompt', () => {
  mainWindow.webContents.send('open-url-prompt');
});

ipcMain.on('open-search-engine-prompt', () => {
  mainWindow.webContents.send('open-search-engine-prompt');
});

ipcMain.on('toggle-theme', () => {
  mainWindow.webContents.send('toggle-theme');
});

ipcMain.on('undo-action', () => {
  mainWindow.webContents.send('undo-action');
});

ipcMain.on('switch-to-tab', (event, index) => {
  mainWindow.webContents.send('switch-to-tab', index);
});

ipcMain.on('open-split-view', () => {
  mainWindow.webContents.send('open-split-view');
});

ipcMain.on('exit-split-view', () => {
  mainWindow.webContents.send('exit-split-view');
});

ipcMain.on('set-website-fullscreen', (event, isFullscreen) => {
  setWebsiteFullscreen(isFullscreen);
});

ipcMain.on('update-title', (event, title) => {
  mainWindow.setTitle(`BaffyNet - ${title}`);
});

ipcMain.on('window-minimize', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
});

ipcMain.handle('window-toggle-maximize', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (mainWindow.isMaximized()) {
    mainWindow.unmaximize();
  } else {
    mainWindow.maximize();
  }
  return mainWindow.isMaximized();
});

ipcMain.on('window-close', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
});

ipcMain.handle('open-external-app', async (event, targetUrl) => {
  if (typeof targetUrl !== 'string' || !targetUrl.trim()) {
    throw new Error('An application URL is required');
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(targetUrl);
  } catch {
    throw new Error('Invalid application URL');
  }

  if (['http:', 'https:', 'javascript:', 'data:', 'file:'].includes(parsedUrl.protocol)) {
    throw new Error('URL does not identify an external application');
  }

  await shell.openExternal(parsedUrl.toString());
  return true;
});

ipcMain.on('check-tabs-count', (event, count) => {
  if (count === 0) {
    mainWindow.close();
  }
});

ipcMain.handle('get-history', () => browsingHistory);
ipcMain.handle('toggle-history', () => { historyEnabled = !historyEnabled; return historyEnabled; });
ipcMain.handle('is-history-enabled', () => historyEnabled);
ipcMain.handle('clear-history', () => { browsingHistory = []; return true; });
ipcMain.handle('remove-history-item', (event, url) => { browsingHistory = browsingHistory.filter(h => h.url !== url); return true; });

// Default keybinds (classic BaffyNet shortcuts)
const defaultKeybinds = {
  help: { key: 'r', ctrl: true, shift: false, action: 'open-help' },
  theme: { key: 'i', ctrl: true, shift: false, action: 'toggle-theme' },
  devtools: { key: 'd', ctrl: true, shift: false, action: 'open-devtools' },
  homepage: { key: 'q', ctrl: true, shift: false, action: 'open-homepage' },
  search: { key: 'j', ctrl: true, shift: false, action: 'open-search' },
  privacy: { key: 'm', ctrl: true, shift: true, action: 'open-privacy' },
  privateTab: { key: 'm', ctrl: true, shift: false, action: 'private-tab' },
  defaultBrowser: { key: '7', ctrl: true, shift: false, action: 'set-default' },
  addons: { key: 'a', ctrl: true, shift: true, action: 'open-addons' },
   history: { key: 'e', ctrl: true, shift: false, action: 'toggle-history' },

   tabs: { key: 'k', ctrl: true, shift: false, action: 'open-tabs' },
   keybinds: { key: 'h', ctrl: true, shift: false, action: 'open-keybinds' },
   newTab: { key: 't', ctrl: true, shift: false, action: 'new-tab' },
   closeTab: { key: 'w', ctrl: true, shift: false, action: 'close-tab' },
  requestInspector: { key: 'x', ctrl: true, shift: false, action: 'open-request-inspector' },
  splitView: { key: 's', ctrl: true, shift: false, action: 'open-split-view' },
switchTab0: { key: '0', ctrl: true, shift: false, action: 'switch-tab-0' },
   switchTab1: { key: '1', ctrl: true, shift: false, action: 'switch-tab-1' },
   switchTab2: { key: '2', ctrl: true, shift: false, action: 'switch-tab-2' },
   switchTab3: { key: '3', ctrl: true, shift: false, action: 'switch-tab-3' },
   switchTab4: { key: '4', ctrl: true, shift: false, action: 'switch-tab-4' },
   switchTab5: { key: '5', ctrl: true, shift: false, action: 'switch-tab-5' },
   switchTab6: { key: '6', ctrl: true, shift: false, action: 'switch-tab-6' },
   switchTab7: { key: '7', ctrl: true, shift: false, action: 'switch-tab-7' },
   switchTab8: { key: '8', ctrl: true, shift: false, action: 'switch-tab-8' },
   switchTab9: { key: '9', ctrl: true, shift: false, action: 'switch-tab-9' },
  reopenTab: { key: 'e', ctrl: true, shift: true, action: 'undo-action' },
blocker: { key: 'b', ctrl: true, shift: false, action: 'open-blocker' },
    openHistory: { key: 'p', ctrl: true, shift: false, action: 'open-history' }
};

let customKeybinds = {};

async function loadKeybinds() {
  if (!keybindsFile) return;
  try {
    const content = await fsPromises.readFile(keybindsFile, 'utf8');
    customKeybinds = JSON.parse(content || '{}');
    if (customKeybinds.splitView?.key === 'x' &&
        customKeybinds.splitView.ctrl === true &&
        customKeybinds.splitView.shift === false) {
      delete customKeybinds.splitView;
      customKeybinds.requestInspector = { key: 'x', ctrl: true, shift: false, action: 'open-request-inspector' };
      await saveKeybinds();
    }
  } catch (e) {
    customKeybinds = {};
    await saveKeybinds();
  }
}

async function saveKeybinds() {
  if (!keybindsFile) return;
  try {
    await fsPromises.writeFile(keybindsFile, JSON.stringify(customKeybinds, null, 2), 'utf8');
  } catch (err) {
    console.error('saveKeybinds error', err);
  }
}

function getKeybinds() {
  return { ...defaultKeybinds, ...customKeybinds };
}

app.on('web-contents-created', (event, contents) => {
  contents.on('before-input-event', (inputEvent, input) => {
    const binding = getKeybinds().splitView;
    if (!mainWindow || contents.hostWebContents !== mainWindow.webContents || !binding) return;

    const key = input.key.toLowerCase();
    if (input.type === 'keyDown' &&
        input.control === binding.ctrl &&
        input.shift === binding.shift &&
        !input.alt &&
        !input.meta &&
        key === binding.key &&
        binding.action === 'open-split-view') {
      inputEvent.preventDefault();
      mainWindow.webContents.send('open-split-view');
    }
  });
});

ipcMain.handle('get-keybinds', () => getKeybinds());
ipcMain.handle('set-keybinds', async (event, keybinds) => {
  customKeybinds = keybinds;
  await saveKeybinds();
  if (mainWindow) {
    mainWindow.webContents.send('keybinds-updated', getKeybinds());
  }
  return true;
});

ipcMain.handle('save-page-html', async (event, url, html) => {
  if (!isMainRenderer(event)) throw new Error('Unauthorized website save request');
  if (typeof html !== 'string' || !html.trim()) throw new Error('Website HTML is empty');

  let fileName = 'website.html';
  try {
    const pageUrl = new URL(url);
    const lastSegment = decodeURIComponent(pageUrl.pathname.split('/').filter(Boolean).pop() || pageUrl.hostname || 'website');
    const safeName = lastSegment
      .replace(/\.[^.]+$/, '')
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .replace(/[. ]+$/g, '')
      .slice(0, 120);
    if (safeName) fileName = `${safeName}.html`;
  } catch (error) {
    console.warn('Could not derive a filename from the page URL:', error);
  }

  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Save website as HTML',
    defaultPath: path.join(app.getPath('downloads'), fileName),
    filters: [{ name: 'HTML files', extensions: ['html', 'htm'] }]
  });
  if (result.canceled || !result.filePath) return { canceled: true, filePath: null };

  await fsPromises.writeFile(result.filePath, html, 'utf8');
  return { canceled: false, filePath: result.filePath };
});

ipcMain.handle('copy-webview-image', (event, webContentsId, x, y) => {
  if (!isMainRenderer(event)) throw new Error('Unauthorized image copy request');
  if (!Number.isInteger(webContentsId) || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) {
    throw new Error('Invalid image copy coordinates');
  }

  const guest = require('electron').webContents.fromId(webContentsId);
  if (!guest || guest.hostWebContents !== event.sender) {
    throw new Error('Image copy request does not belong to the browser window');
  }

  guest.copyImageAt(x, y);
  return true;
});

ipcMain.handle('print-selected-text', async (event, text) => {
  if (!isMainRenderer(event)) throw new Error('Unauthorized print request');
  if (typeof text !== 'string' || !text.trim()) throw new Error('No selected text to print');

  const printableText = text.slice(0, 10000);
  const escapedText = printableText
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Print selection</title><style>body{margin:24mm;font:12pt/1.5 Arial,sans-serif;color:#111}pre{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}</style></head><body><pre>${escapedText}</pre></body></html>`;
  let printWindow;

  try {
    printWindow = new BrowserWindow({
      parent: mainWindow,
      show: false,
      width: 640,
      height: 480,
      autoHideMenuBar: true,
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }
    });
    await printWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);

    return await new Promise((resolve) => {
      printWindow.webContents.print({ silent: false }, (success, failureReason) => {
        const cancelled = !success && /cancel/i.test(failureReason || '');
        if (!success && !cancelled) {
          console.error('Could not print selected text:', failureReason);
        }
        resolve({ success, cancelled, error: success || cancelled ? null : failureReason });
      });
    });
  } catch (error) {
    console.error('Could not open print dialog for selected text:', error);
    throw error;
  } finally {
    if (printWindow && !printWindow.isDestroyed()) printWindow.close();
  }
});

// Open the user's downloads folder
ipcMain.handle('open-download-folder', async () => {
  try {
    const downloadsPath = app.getPath('downloads');
    // Downloads folder is now open
    await shell.openPath(downloadsPath);
    return true;
  } catch (err) {
    console.error('Error opening downloads folder:', err);
    return false;
  }
});

// Show an item in folder (highlight the file)
ipcMain.handle('show-item-in-folder', (event, filePath) => {
  try {
    shell.showItemInFolder(filePath);
    return true;
  } catch (err) {
    console.error('Error showing item in folder:', err);
    return false;
  }
});

// ==================== BLOCKER SYSTEM ====================
let blockedSites = new Set();
let blockerListener = null;
const requestLog = new Map();
function normalizeBlockedSite(site) {
  if (!site || typeof site !== 'string') return '';
  try {
    const value = site.includes('://') ? new URL(site).hostname : site;
    return value.trim().toLowerCase().replace(/^www\./, '').replace(/\/$/, '');
  } catch (error) {
    return '';
  }
}

function loadBlocklist() {
  return (async () => {
    try {
      const content = await fsPromises.readFile(blocklistFile, 'utf8');
      const sites = JSON.parse(content || '[]');
      blockedSites.clear();
      sites.forEach(site => blockedSites.add(site.toLowerCase()));
      console.log('Blocklist loaded:', Array.from(blockedSites));
      applyBlockerToSession();
    } catch (e) {
      console.log('No blocklist file found, starting fresh');
      applyBlockerToSession();
    }
  })();
}

function saveBlocklist() {
  return (async () => {
    try {
      await fsPromises.writeFile(blocklistFile, JSON.stringify(Array.from(blockedSites), null, 2), 'utf8');
      console.log('Blocklist saved');
    } catch (err) {
      console.error('Error saving blocklist:', err);
    }
  })();
}

function isUrlBlocked(url) {
  try {
    const urlObj = new URL(url);
    const hostname = urlObj.hostname.toLowerCase();
    for (const blocked of blockedSites) {
      if (hostname === blocked || hostname.endsWith('.' + blocked)) {
        return true;
      }
    }
  } catch (e) {}
  return false;
}

function applyBlockerToSession() {
  const browserSessions = [session.defaultSession, isolatedSession].filter(Boolean);
  if (!browserSessions.length) return;
  browserSessions.forEach(browserSession => {
    if (blockerListener) {
      try { browserSession.webRequest.onBeforeRequest.removeListener(blockerListener); } catch (e) {}
    }
  });
  blockerListener = (details, callback) => {
    try {
      const url = new URL(details.url);
      if (url.protocol === 'http:' || url.protocol === 'https:') {
        let pageOrigin = details.initiator || '';
        try {
          const owner = require('electron').webContents.fromId(details.webContentsId);
          pageOrigin = new URL(owner.getURL()).origin;
        } catch (e) {}

        if (pageOrigin) {
          const entries = requestLog.get(pageOrigin) || [];
          const existing = entries.find(entry => entry.url === details.url);
          if (existing) {
            existing.lastSeen = Date.now();
            existing.count += 1;
          } else {
            entries.unshift({
              url: details.url,
              domain: url.hostname,
              resourceType: details.resourceType || 'other',
              method: details.method || 'GET',
              count: 1,
              lastSeen: Date.now()
            });
          }
          requestLog.set(pageOrigin, entries.slice(0, 200));
        }
      }

      const hostname = url.hostname.toLowerCase();
      for (const blocked of blockedSites) {
        if (hostname === blocked || hostname.endsWith('.' + blocked)) {
          console.log('Blocked request to:', hostname);
          callback({ cancel: true });
          return;
        }
      }

    } catch (e) {}
    callback({ cancel: false });
  };
  browserSessions.forEach(browserSession => {
    browserSession.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, blockerListener);
  });

}

function setupNavigationBlocker() {
  const browserSessions = [session.defaultSession, isolatedSession].filter(Boolean);
  if (!browserSessions.length) return;

  app.on('web-contents-created', (event, webContents) => {
    if (!browserSessions.includes(webContents.session)) return;

    webContents.on('will-navigate', (navigationEvent, url) => {
      if (!isUrlBlocked(url)) return;

      console.log('Blocked navigation to:', url);
      navigationEvent.preventDefault();
      webContents.loadURL('data:text/html,' + encodeURIComponent(
        '<html><head><title>Blocked</title></head><body style="background:#25242b;color:#f0f0f0;font-family:sans-serif;display:flex;justify-content:center;align-items:center;height:100vh;margin:0;"><div style="text-align:center;"><h1>(X) SmartBlocker</h1><p>This site has been blocked by BaffyNet Browser.</p><p style="color:#888;">Press Ctrl+B to manage blocked sites</p></div></body></html>'
      ));
    });
  });
}

ipcMain.handle('get-blocked-sites', () => {
  return Array.from(blockedSites);
});

ipcMain.handle('add-blocked-site', async (event, site) => {
  if (site && site.trim()) {
    const normalized = normalizeBlockedSite(site);
    if (normalized && !blockedSites.has(normalized)) {
      blockedSites.add(normalized);
      await saveBlocklist();
      applyBlockerToSession();
      console.log('Added to blocklist:', normalized);
      return true;
    }
  }
  return false;
});

ipcMain.handle('remove-blocked-site', async (event, site) => {
  const normalized = normalizeBlockedSite(site);
  if (normalized && blockedSites.has(normalized)) {
    blockedSites.delete(normalized);
    await saveBlocklist();
    applyBlockerToSession();
    console.log('Removed from blocklist:', normalized);
    return true;
  }
  return false;
});

ipcMain.handle('is-site-blocked', (event, url) => {
  return isUrlBlocked(url);
});

ipcMain.handle('get-request-log', (event, pageUrl) => {
  try {
    const origin = new URL(pageUrl || '').origin;
    return requestLog.get(origin) || [];
  } catch (error) {
    return [];
  }
});

ipcMain.handle('block-request-site', async (event, site) => {
  const normalized = normalizeBlockedSite(site);
  if (!normalized || blockedSites.has(normalized)) return false;
  blockedSites.add(normalized);
  await saveBlocklist();
  applyBlockerToSession();
  return true;
});

// Initialize blocker when app is ready
app.whenReady().then(async () => {
  keybindsFile = path.join(app.getPath('userData'), 'keybinds.json');
  blocklistFile = path.join(app.getPath('userData'), 'blocklist.json');

  loadBlocklist().catch(error => console.error('Blocklist initialization error:', error));
  setupNavigationBlocker();
  loadKeybinds().catch(() => {});
});
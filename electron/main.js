import { app, BrowserWindow, ipcMain, nativeImage, net, protocol, safeStorage, session, shell } from 'electron';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
    appendFile as appendFileCallback,
    createWriteStream,
    openAsBlob,
    readFileSync
} from 'node:fs';
import { appendFile, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import dotenv from 'dotenv';
import DiscordRPC from 'discord-rpc';
import {
    clearDesktopAuthSession,
    readDesktopAuthSession,
    writeDesktopAuthSession
} from './desktop-auth-session.js';
import { createDesktopUpdater } from './desktop-updater.js';

const localFrontendScheme = 'amgc';
const localFrontendOrigin = `${localFrontendScheme}://app`;
const localFrontendUrl = `${localFrontendOrigin}/`;
protocol.registerSchemesAsPrivileged([{
    scheme: localFrontendScheme,
    privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        allowServiceWorkers: true,
        stream: true
    }
}]);

const productionUrl = 'https://mmamgc.onrender.com/';
const legacyStorageOrigin = new URL(productionUrl).origin;
const developmentUrl = 'http://127.0.0.1:5163/';
const isDevelopment = process.argv.includes('--dev');
const appUrl = isDevelopment ? developmentUrl : localFrontendUrl;
const trustedOrigins = new Set([localFrontendOrigin, new URL(developmentUrl).origin]);
const desktopDownloadKey = randomBytes(32).toString('hex');
let mainWindow = null;
let legacyStorageMigrationWindow = null;
let desktopUpdateProgressWindow = null;
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (hasSingleInstanceLock) {
    app.on('second-instance', () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
    });
} else {
    app.quit();
}
let legacyStorageMigrationFinished = false;
let legacyStorageMigrationStarting = null;
let legacyStorageTransferSequence = 0;
const pendingLegacyStorageTransfers = new Map();
const legacyStorageExporterScript = `(() => {
    const send = payload => window.amgcStorageMigration.transferLegacyStorage(payload);
    const readRecord = (database, storeName, key) => new Promise((resolve, reject) => {
        const request = database.transaction(storeName, 'readonly').objectStore(storeName).get(key);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error || new Error('No se pudo leer un registro de la caché anterior.'));
    });
    const encodeBlob = async blob => {
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let binary = '';
        for (let offset = 0; offset < bytes.length; offset += 32768) {
            binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
        }
        return { __amgcBlob: true, type: blob.type || '', data: btoa(binary) };
    };
    const run = async () => {
        const entries = [];
        for (let index = 0; index < localStorage.length; index += 1) {
            const key = localStorage.key(index);
            if (key !== null) entries.push([key, localStorage.getItem(key) || '']);
        }
        await send({ type: 'localStorage', entries });

        const databases = await indexedDB.databases();
        const offlineDatabase = databases.find(database => database.name === 'amgc-offline-cache');
        if (offlineDatabase) {
            const openRequest = indexedDB.open(offlineDatabase.name);
            const database = await new Promise((resolve, reject) => {
                openRequest.onsuccess = () => resolve(openRequest.result);
                openRequest.onerror = () => reject(openRequest.error || new Error('No se pudo abrir la caché anterior.'));
            });
            try {
                for (const storeName of ['libraries', 'playlists', 'friends', 'media']) {
                    if (!database.objectStoreNames.contains(storeName)) continue;
                    const keys = await new Promise((resolve, reject) => {
                        const request = database.transaction(storeName, 'readonly').objectStore(storeName).getAllKeys();
                        request.onsuccess = () => resolve(request.result || []);
                        request.onerror = () => reject(request.error || new Error('No se pudieron leer las claves offline.'));
                    });
                    for (const key of keys) {
                        const record = await readRecord(database, storeName, key);
                        if (!record) continue;
                        if (storeName === 'media' && record.blob instanceof Blob) {
                            record.blob = await encodeBlob(record.blob);
                        }
                        await send({ type: 'record', storeName, record });
                    }
                }
            } finally {
                database.close();
            }
        }
        await send({ type: 'complete' });
    };
    void run().catch(async error => {
        try {
            await send({ type: 'error', message: error?.message || 'Falló la migración del almacenamiento local.' });
        } catch (transferError) {
            console.error('No se pudo notificar el error de migración.', transferError);
        }
    });
})()`;
function createTaskbarIcon(png) {
    return nativeImage.createFromBuffer(Buffer.from(png, 'base64'));
}

const taskbarIcons = {
    previous: createTaskbarIcon('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAANklEQVR4nGNgGD7gPxQQUkO2AQQtwKXgPxogyQB0zSQZgE0zfQ2g2Au4DCHZAGLlKU9IQxcAALVZ3yEl5u/fAAAAAElFTkSuQmCC'),
    play: createTaskbarIcon('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAANElEQVR4nGNgGH7gPxBQbAAMUGwAWQZhM4AkQ3AZQLRBNDOAIi8QrRndAJI0IhtAlsahCwBxObdJV+HtsQAAAABJRU5ErkJggg=='),
    pause: createTaskbarIcon('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGklEQVR4nGNgGF7gPxIgRW7UgFEDqGvA0AQAuPvvEbI20YkAAAAASUVORK5CYII='),
    next: createTaskbarIcon('iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAANElEQVR4nGNgGH7gPxAQkserhpACog3ApZBkA9AVk2UAsoaBMYAiL+CSJ2gAufKUJ6ShBwD5zt8hSArCBwAAAABJRU5ErkJggg==')
};
const electronProfile = process.env.AMGC_ELECTRON_PROFILE;
if (electronProfile) {
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(electronProfile)) {
        throw new Error('AMGC_ELECTRON_PROFILE solo puede contener letras, números, guiones y guiones bajos.');
    }
    app.setPath('userData', path.join(app.getPath('appData'), 'AMGC-Test', electronProfile));
}
let downloaderProcess = null;
let downloaderReadyPromise = null;
let discordRpcClient = null;
let discordRpcClientId = '';
let discordRpcReconnectTimer = null;
let discordRpcReady = false;
let pendingDiscordPresence = null;
let discordPresenceRevision = 0;
let isQuitting = false;
let discordRpcLastError = null;
let discordRpcLastActivityAt = null;
let discordLastArtworkStatus = null;
let desktopUpdater = null;
let desktopUpdateCheckTimer = null;
let desktopUpdateLastCheckAt = 0;
const DESKTOP_UPDATE_CHECK_INTERVAL_MS = 5 * 60 * 1000;
let desktopUpdateState = {
    status: 'checking',
    version: null,
    progress: 0,
    currentVersion: app.getVersion(),
    updateAvailable: false,
    logMessage: '',
    logHistory: [],
    sequence: 0
};
let desktopUpdateLogPath = null;
let desktopUpdateLogWrite = Promise.resolve();
let lastLoggedDownloadBucket = -1;

function formatDesktopUpdateTimestamp(date = new Date()) {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('es-ES', {
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23'
    }).formatToParts(date).map(({ type, value }) => [type, value]));
    return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function writeDesktopUpdateLog(message, { reset = false } = {}) {
    if (!desktopUpdateLogPath || !message) return;
    desktopUpdateLogWrite = desktopUpdateLogWrite.then(async () => {
        if (reset) await writeFile(desktopUpdateLogPath, '', 'utf8');
        await appendFile(desktopUpdateLogPath, `${message}\n`, 'utf8');
    }).catch(error => {
        console.error('No se pudo escribir el log de actualización.', error);
    });
}

function getDesktopUpdateLogMessage(state) {
    if (state.error) return `Error: ${state.error}`;
    if (state.status === 'checking') return 'Comprobando si hay actualizaciones...';
    if (state.status === 'available') return `Actualización ${state.version} disponible.`;
    if (state.status === 'downloading') {
        const bucket = Math.floor((state.progress || 0) / 10) * 10;
        if (bucket <= lastLoggedDownloadBucket) return '';
        lastLoggedDownloadBucket = bucket;
        return `Descargando actualización: ${state.progress || 0}%.`;
    }
    if (state.status === 'downloaded') return 'Descarga verificada. Preparando la instalación...';
    if (state.status === 'installing') return `Instalando actualización ${state.version}...`;
    if (state.status === 'not-available') return 'AMGC ya está actualizado.';
    return '';
}

function createDesktopUpdateProgressWindow() {
    if (desktopUpdateProgressWindow && !desktopUpdateProgressWindow.isDestroyed()) {
        desktopUpdateProgressWindow.show();
        desktopUpdateProgressWindow.focus();
        return desktopUpdateProgressWindow;
    }

    const iconPath = path.join(app.getAppPath(), 'dist', 'chaos.ico');
    const iconBuffer = readFileSync(iconPath);
    const progressIcon = nativeImage.createFromBuffer(iconBuffer);
    const progressIconDataUrl = `data:image/x-icon;base64,${iconBuffer.toString('base64')}`;
    const window = new BrowserWindow({
        width: 476,
        height: 379,
        minWidth: 476,
        minHeight: 379,
        maxWidth: 476,
        maxHeight: 379,
        resizable: false,
        show: false,
        title: 'Actualización de AMGC',
        backgroundColor: '#050505',
        icon: progressIcon.isEmpty() ? undefined : progressIcon,
        titleBarStyle: 'hidden',
        titleBarOverlay: {
            color: '#050505',
            symbolColor: '#ededed',
            height: 32
        },
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(app.getAppPath(), 'electron', 'update-progress-preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true
        }
    });
    desktopUpdateProgressWindow = window;
    window.on('closed', () => {
        if (desktopUpdateProgressWindow === window) desktopUpdateProgressWindow = null;
    });
    window.once('ready-to-show', () => window.show());
    window.webContents.on('did-finish-load', () => {
        window.webContents.send('amgc:update-progress:state', {
            ...desktopUpdateState,
            iconDataUrl: progressIconDataUrl
        });
    });
    void window.loadFile(path.join(app.getAppPath(), 'electron', 'update-progress.html')).catch(error => {
        console.error('No se pudo abrir la ventana de progreso de actualización.', error);
        if (!window.isDestroyed()) window.close();
    });
    return window;
}

function setDesktopUpdateState(nextState) {
    const previousStatus = desktopUpdateState.status;
    const previousError = desktopUpdateState.error;
    const resetLog = nextState.status === 'downloading' && (nextState.progress || 0) === 0;
    if (resetLog) {
        desktopUpdateLogWrite = desktopUpdateLogWrite.then(() => writeFile(desktopUpdateLogPath, '', 'utf8'))
            .catch(error => console.error('No se pudo reiniciar el log de actualización.', error));
        desktopUpdateState.logHistory = [];
        lastLoggedDownloadBucket = -1;
    }
    const logMessage = getDesktopUpdateLogMessage(nextState);
    if (logMessage) {
        const logEntry = `${formatDesktopUpdateTimestamp()} ${logMessage}`;
        desktopUpdateState.logHistory = [...desktopUpdateState.logHistory, logEntry].slice(-100);
        writeDesktopUpdateLog(logEntry);
    }
    desktopUpdateState = {
        ...desktopUpdateState,
        ...nextState,
        error: nextState.error || null,
        currentVersion: app.getVersion(),
        updateAvailable: ['available', 'downloading', 'downloaded', 'installing'].includes(nextState.status)
            && Boolean(nextState.version),
        logMessage,
        sequence: desktopUpdateState.sequence + 1
    };
    const enteringUpdatePhase = ['downloading', 'downloaded', 'installing'].includes(desktopUpdateState.status)
        && desktopUpdateState.status !== previousStatus;
    const updatePhaseFailed = desktopUpdateState.error
        && desktopUpdateState.error !== previousError
        && ['downloading', 'downloaded', 'installing'].includes(previousStatus);
    if (enteringUpdatePhase || updatePhaseFailed) {
        createDesktopUpdateProgressWindow();
    }
    BrowserWindow.getAllWindows().forEach(window => {
        if (!window.webContents.isDestroyed()) {
            window.webContents.send('amgc:update-state', desktopUpdateState);
        }
    });
    if (desktopUpdateProgressWindow && !desktopUpdateProgressWindow.isDestroyed()) {
        desktopUpdateProgressWindow.webContents.send('amgc:update-progress:state', desktopUpdateState);
    }
}

function updateTaskbarButtons(window, isPlaying) {
    if (process.platform !== 'win32' || window.isDestroyed()) return;
    window.setThumbarButtons([
        {
            tooltip: 'Canción anterior',
            icon: taskbarIcons.previous,
            click: () => window.webContents.send('amgc:taskbar-control', 'previous')
        },
        {
            tooltip: isPlaying ? 'Pausar' : 'Reproducir',
            icon: isPlaying ? taskbarIcons.pause : taskbarIcons.play,
            click: () => window.webContents.send('amgc:taskbar-control', 'play-pause')
        },
        {
            tooltip: 'Siguiente canción',
            icon: taskbarIcons.next,
            click: () => window.webContents.send('amgc:taskbar-control', 'next')
        }
    ]);
}

function initializeDesktopUpdates() {
    if (!app.isPackaged || process.platform !== 'win32') return;

    desktopUpdateLogPath = path.join(app.getPath('userData'), 'update-helper.log');
    desktopUpdater = createDesktopUpdater({ app, setState: setDesktopUpdateState });
    const checkForUpdatesInBackground = () => {
        if (!desktopUpdater) return;
        const now = Date.now();
        if (now - desktopUpdateLastCheckAt < 60 * 1000) return;
        desktopUpdateLastCheckAt = now;
        void desktopUpdater.checkForUpdates().catch(error => {
            console.error('No se pudo comprobar si hay actualizaciones de AMGC.', error);
        });
    };
    checkForUpdatesInBackground();
    desktopUpdateCheckTimer = setInterval(checkForUpdatesInBackground, DESKTOP_UPDATE_CHECK_INTERVAL_MS);
    for (const browserWindow of BrowserWindow.getAllWindows()) {
        browserWindow.on('focus', checkForUpdatesInBackground);
    }
}

function logDiscordRpc(message) {
    const line = `${new Date().toISOString()} ${message}\n`;
    appendFileCallback(path.join(app.getPath('userData'), 'discord-rpc.log'), line, error => {
        if (error) console.error('[Discord RPC] No se pudo escribir el registro local.', error);
    });
}

function logDiscordArtworkStatus(status, message) {
    if (discordLastArtworkStatus === status) return;
    discordLastArtworkStatus = status;
    logDiscordRpc(message);
}

function readApplicationConfiguration() {
    const configurationDirectory = app.isPackaged ? app.getPath('userData') : app.getAppPath();
    const configurationPath = path.join(configurationDirectory, '.env');
    try {
        return dotenv.parse(readFileSync(configurationPath));
    } catch (error) {
        if (error.code === 'ENOENT') return {};
        throw error;
    }
}

function getLocalMp3Directory() {
    return path.join(app.getPath('userData'), 'MP3');
}

function publishYoutubeDownloadProgress(update) {
    const hasPercent = Number.isFinite(update?.percent);
    const hasDownloadedBytes = Number.isSafeInteger(update?.downloadedBytes)
        && update.downloadedBytes >= 0;
    if (
        !update
        || typeof update.requestId !== 'string'
        || !/^[a-zA-Z0-9_-]{1,100}$/.test(update.requestId)
        || !['download', 'processing', 'uploading'].includes(update.phase)
        || (!hasPercent && !(update.phase === 'download' && hasDownloadedBytes))
    ) return;
    const progress = {
        requestId: update.requestId,
        phase: update.phase,
        percent: hasPercent ? Math.min(100, Math.max(0, update.percent)) : null
    };
    for (const field of ['downloadedBytes', 'totalBytes', 'audioSizeBytes']) {
        if (Number.isSafeInteger(update[field]) && update[field] >= 0) {
            progress[field] = update[field];
        }
    }
    BrowserWindow.getAllWindows().forEach(window => {
        if (!window.webContents.isDestroyed()) {
            window.webContents.send('amgc:youtube-download-progress', progress);
        }
    });
}

function getYoutubeCookiesFile() {
    const configurationDirectory = app.isPackaged ? app.getPath('userData') : app.getAppPath();
    const configuration = readApplicationConfiguration();
    const cookiesFile = process.env.YOUTUBE_COOKIES_FILE || configuration.YOUTUBE_COOKIES_FILE;
    if (!cookiesFile) return null;
    return path.isAbsolute(cookiesFile)
        ? cookiesFile
        : path.resolve(configurationDirectory, cookiesFile);
}

function startLocalDownloader() {
    if (downloaderReadyPromise) return downloaderReadyPromise;

    const applicationPath = app.getAppPath();
    const serverPath = app.isPackaged
        ? path.join(path.dirname(applicationPath), 'app.asar.unpacked', 'backend', 'server.js')
        : path.join(applicationPath, 'backend', 'server.js');
    const inheritedEnvironment = {};
    for (const key of [
        'PATH',
        'SystemRoot',
        'WINDIR',
        'TEMP',
        'TMP',
        'HOME',
        'USERPROFILE',
        'APPDATA',
        'LOCALAPPDATA'
    ]) {
        if (process.env[key]) inheritedEnvironment[key] = process.env[key];
    }
    const youtubeCookiesFile = getYoutubeCookiesFile();
    downloaderProcess = spawn(process.execPath, [serverPath], {
        cwd: app.getPath('userData'),
        env: {
            ...inheritedEnvironment,
            ELECTRON_RUN_AS_NODE: '1',
            amgc_DESKTOP_DOWNLOADER: 'true',
            amgc_DESKTOP_DOWNLOAD_KEY: desktopDownloadKey,
            amgc_DESKTOP_DOWNLOAD_DIRECTORY: getLocalMp3Directory(),
            NODE_ENV: 'development',
            PORT: '0',
            ...(youtubeCookiesFile ? { YOUTUBE_COOKIES_FILE: youtubeCookiesFile } : {})
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
    });

    downloaderReadyPromise = new Promise((resolve, reject) => {
        let settled = false;
        let stdoutBuffer = '';
        const timeout = setTimeout(() => {
            if (settled) return;
            settled = true;
            downloaderProcess?.kill();
            downloaderProcess = null;
            downloaderReadyPromise = null;
            reject(new Error('El servicio local de descargas no inició dentro del tiempo esperado.'));
        }, 30000);

        downloaderProcess.stdout.on('data', chunk => {
            stdoutBuffer += chunk.toString();
            const lines = stdoutBuffer.split(/\r\n|\n|\r/);
            stdoutBuffer = lines.pop() || '';
            lines.forEach(line => {
                if (line.startsWith('AMGC_DESKTOP_YT_PROGRESS:')) {
                    try {
                        publishYoutubeDownloadProgress(JSON.parse(
                            line.slice('AMGC_DESKTOP_YT_PROGRESS:'.length)
                        ));
                    } catch (error) {
                        console.error('El descargador local emitió un progreso de descarga no válido.', error);
                    }
                }
                const readyMatch = line.match(/amgc_DESKTOP_DOWNLOADER_READY:(\d+)/);
                if (!readyMatch || settled) return;
                settled = true;
                clearTimeout(timeout);
                resolve(`http://127.0.0.1:${readyMatch[1]}`);
            });
        });

        downloaderProcess.stderr.on('data', chunk => {
            console.error('[Descargador local]', chunk.toString().trim());
        });

        downloaderProcess.once('error', error => {
            clearTimeout(timeout);
            if (!settled) {
                settled = true;
                reject(error);
            }
            downloaderReadyPromise = null;
        });

        downloaderProcess.once('exit', (code, signal) => {
            clearTimeout(timeout);
            downloaderProcess = null;
            downloaderReadyPromise = null;
            if (!settled) {
                settled = true;
                reject(new Error(`El servicio local de descargas se cerró (${signal || code}).`));
            }
        });
    });

    return downloaderReadyPromise;
}

function isTrustedSender(event) {
    try {
        return trustedOrigins.has(getUrlOrigin(event.senderFrame.url));
    } catch {
        return false;
    }
}

function getUrlOrigin(value) {
    const url = new URL(value);
    if (
        url.protocol === `${localFrontendScheme}:`
        && url.hostname === 'app'
        && !url.port
        && !url.username
        && !url.password
    ) {
        return localFrontendOrigin;
    }
    return url.origin;
}

function isValidLegacyStoragePayload(payload) {
    if (!payload || typeof payload !== 'object') return false;
    if (payload.type === 'localStorage') {
        return Array.isArray(payload.entries)
            && payload.entries.every(entry => (
                Array.isArray(entry)
                && typeof entry[0] === 'string'
                && typeof entry[1] === 'string'
            ));
    }
    if (payload.type === 'record') {
        return ['libraries', 'playlists', 'friends', 'media'].includes(payload.storeName)
            && payload.record
            && typeof payload.record === 'object'
            && !Array.isArray(payload.record);
    }
    return payload.type === 'complete'
        || (payload.type === 'error' && typeof payload.message === 'string');
}

async function startLegacyStorageMigration() {
    if (isDevelopment) return { status: 'skipped-in-development' };
    if (legacyStorageMigrationFinished) return { status: 'complete' };
    if (legacyStorageMigrationWindow && !legacyStorageMigrationWindow.isDestroyed()) {
        return { status: 'running' };
    }
    if (legacyStorageMigrationStarting) return legacyStorageMigrationStarting;

    legacyStorageMigrationStarting = (async () => {
        await session.defaultSession.clearStorageData({
            origin: legacyStorageOrigin,
            storages: ['serviceworkers']
        });
        if (!mainWindow || mainWindow.isDestroyed()) {
            throw new Error('La ventana principal de AMGC ya no está disponible.');
        }

        const migrationWindow = new BrowserWindow({
            show: false,
            width: 360,
            height: 240,
            webPreferences: {
                preload: path.join(app.getAppPath(), 'electron', 'migration-preload.cjs'),
                contextIsolation: true,
                nodeIntegration: false,
                sandbox: true,
                webSecurity: true
            }
        });
        legacyStorageMigrationWindow = migrationWindow;
        migrationWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        migrationWindow.webContents.on('will-navigate', (event, targetUrl) => {
            try {
                if (getUrlOrigin(targetUrl) !== legacyStorageOrigin) event.preventDefault();
            } catch {
                event.preventDefault();
            }
        });
        migrationWindow.webContents.once('did-finish-load', () => {
            if (legacyStorageMigrationWindow !== migrationWindow) return;
            void migrationWindow.webContents.executeJavaScript(legacyStorageExporterScript)
                .catch(error => {
                    console.error('No se pudo leer la caché anterior de Electron.', error);
                    migrationWindow.webContents.send('amgc:legacy-storage-error', error.message);
                });
        });
        migrationWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
            if (!isMainFrame || errorCode === -3) return;
            console.warn(`No se pudo abrir la caché anterior para migrarla: ${errorDescription} (${errorCode}).`);
            mainWindow?.webContents.send(
                'amgc:legacy-storage-error',
                'No fue posible acceder todavía a la caché anterior. Se volverá a intentar al iniciar AMGC.'
            );
            migrationWindow.close();
            legacyStorageMigrationWindow = null;
        });
        migrationWindow.on('closed', () => {
            if (legacyStorageMigrationWindow === migrationWindow) {
                legacyStorageMigrationWindow = null;
            }
        });

        await migrationWindow.loadURL(productionUrl);
        return { status: 'running' };
    })().finally(() => {
        legacyStorageMigrationStarting = null;
    });
    return legacyStorageMigrationStarting;
}

ipcMain.handle('amgc:legacy-storage-start', event => {
    if (!isTrustedSender(event) || event.sender.id !== mainWindow?.webContents.id) {
        throw new Error('Origen no autorizado para migrar el almacenamiento local.');
    }
    return startLegacyStorageMigration();
});

ipcMain.handle('amgc:legacy-storage-transfer', (event, payload) => {
    let senderOrigin = '';
    try {
        senderOrigin = getUrlOrigin(event.senderFrame.url);
    } catch {
        senderOrigin = '';
    }
    if (
        !legacyStorageMigrationWindow
        || event.sender.id !== legacyStorageMigrationWindow.webContents.id
        || senderOrigin !== legacyStorageOrigin
        || !isValidLegacyStoragePayload(payload)
    ) {
        throw new Error('El origen no está autorizado para transferir datos de almacenamiento.');
    }
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) {
        throw new Error('La ventana principal de AMGC ya no está disponible.');
    }

    const transferId = ++legacyStorageTransferSequence;
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            pendingLegacyStorageTransfers.delete(transferId);
            reject(new Error('La migración local no recibió confirmación a tiempo.'));
        }, payload.storeName === 'media' ? 120000 : 30000);
        pendingLegacyStorageTransfers.set(transferId, {
            resolve,
            reject,
            timeout,
            type: payload.type
        });
        mainWindow.webContents.send('amgc:legacy-storage-record', { transferId, payload });
    });
});

ipcMain.handle('amgc:legacy-storage-ack', (event, transferId, errorMessage = '') => {
    if (!isTrustedSender(event) || event.sender.id !== mainWindow?.webContents.id) {
        throw new Error('Origen no autorizado para confirmar la migración local.');
    }
    const transfer = pendingLegacyStorageTransfers.get(transferId);
    if (!transfer) return false;
    clearTimeout(transfer.timeout);
    pendingLegacyStorageTransfers.delete(transferId);
    if (errorMessage) {
        transfer.reject(new Error(String(errorMessage)));
        return true;
    }
    transfer.resolve(true);
    if (transfer.type === 'complete') {
        legacyStorageMigrationFinished = true;
        setTimeout(() => {
            if (legacyStorageMigrationWindow && !legacyStorageMigrationWindow.isDestroyed()) {
                legacyStorageMigrationWindow.close();
            }
        }, 300);
    } else if (transfer.type === 'error') {
        if (legacyStorageMigrationWindow && !legacyStorageMigrationWindow.isDestroyed()) {
            legacyStorageMigrationWindow.close();
        }
    }
    return true;
});

ipcMain.on('amgc:taskbar-playback-state', (event, isPlaying) => {
    if (!isTrustedSender(event) || typeof isPlaying !== 'boolean') return;
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window) updateTaskbarButtons(window, isPlaying);
});

function replyDesktopAuthSessionRequest(event, operation, errorMessage) {
    if (!isTrustedSender(event)) {
        event.returnValue = { success: false, error: 'Origen no autorizado para acceder a la sesión guardada.' };
        return;
    }
    try {
        event.returnValue = { success: true, value: operation() };
    } catch (error) {
        console.error(errorMessage, error);
        event.returnValue = {
            success: false,
            error: error.message || 'No se pudo actualizar la sesión guardada.'
        };
    }
}

function getDesktopAuthSessionPath() {
    return path.join(app.getPath('userData'), 'desktop-auth-session.bin');
}

ipcMain.handle('amgc:auth-session:get', event => {
    if (!isTrustedSender(event)) {
        throw new Error('Origen no autorizado para acceder a la sesión guardada.');
    }
    return readDesktopAuthSession(getDesktopAuthSessionPath(), safeStorage);
});

ipcMain.on('amgc:auth-session:save', (event, authSession) => {
    replyDesktopAuthSessionRequest(
        event,
        () => {
            writeDesktopAuthSession(getDesktopAuthSessionPath(), safeStorage, authSession);
            return true;
        },
        'No se pudo guardar la sesión cifrada de AMGC.'
    );
});

ipcMain.on('amgc:auth-session:clear', event => {
    replyDesktopAuthSessionRequest(
        event,
        () => {
            clearDesktopAuthSession(getDesktopAuthSessionPath());
            return true;
        },
        'No se pudo borrar la sesión cifrada de AMGC.'
    );
});

ipcMain.handle('amgc:update:get-state', event => {
    if (!isTrustedSender(event)) throw new Error('Origen no autorizado para consultar actualizaciones.');
    return desktopUpdateState;
});

ipcMain.handle('amgc:update:check', async event => {
    if (!isTrustedSender(event)) throw new Error('Origen no autorizado para comprobar actualizaciones.');
    if (!app.isPackaged || process.platform !== 'win32' || !desktopUpdater) {
        throw new Error('La comprobación de actualizaciones no está disponible en esta instalación.');
    }
    return desktopUpdater.checkForUpdates();
});

ipcMain.handle('amgc:update:download', async event => {
    if (!isTrustedSender(event)) throw new Error('Origen no autorizado para descargar actualizaciones.');
    if (!app.isPackaged || !desktopUpdater || desktopUpdateState.status !== 'available') {
        throw new Error('No hay una actualización disponible para descargar.');
    }
    return desktopUpdater.downloadUpdate();
});

ipcMain.handle('amgc:update:install', async event => {
    if (!isTrustedSender(event)) throw new Error('Origen no autorizado para instalar actualizaciones.');
    if (!app.isPackaged || !desktopUpdater || desktopUpdateState.status !== 'downloaded') {
        throw new Error('La actualización aún no está lista para instalarse.');
    }
    try {
        await desktopUpdateLogWrite;
        await desktopUpdater.installUpdate();
    } catch (error) {
        setDesktopUpdateState({
            ...desktopUpdateState,
            status: 'available',
            error: error.message || 'No se pudo iniciar el helper de actualización.'
        });
        throw error;
    }
    await desktopUpdateLogWrite;
    app.quit();
    const forcedExitTimer = setTimeout(() => {
        console.error('AMGC no terminó de cerrarse para la actualización; se cierra el proceso principal.');
        app.exit(0);
    }, 10000);
    forcedExitTimer.unref();
});

function scheduleDiscordRpcReconnect() {
    if (isQuitting || discordRpcReconnectTimer || !discordRpcClientId) return;
    discordRpcReconnectTimer = setTimeout(() => {
        discordRpcReconnectTimer = null;
        connectDiscordRpc();
    }, 15000);
    discordRpcReconnectTimer.unref();
}

async function publishDiscordPresenceSnapshot(presence, revision) {
    if (!discordRpcReady || !discordRpcClient) return false;
    const client = discordRpcClient;
    try {
        if (!presence) {
            await client.clearActivity();
            if (revision !== discordPresenceRevision || client !== discordRpcClient) return false;
            discordRpcLastActivityAt = null;
            logDiscordRpc('Presencia borrada.');
            return true;
        }

        const { songName, artist, currentTime, duration, isPlaying, largeImageUrl, discordImageText } = presence;
        if (!isPlaying) {
            await client.clearActivity();
            if (revision !== discordPresenceRevision || client !== discordRpcClient) return false;
            discordRpcLastActivityAt = null;
            logDiscordRpc('Presencia borrada porque la reproduccion esta pausada.');
            return true;
        }

        const activity = {
            type: 2,
            details: songName,
            state: artist,
            status_display_type: 2,
            instance: false
        };
        if (largeImageUrl) {
            activity.assets = {
                large_image: largeImageUrl,
                ...(discordImageText ? { large_text: discordImageText } : {})
            };
            logDiscordArtworkStatus('attached', 'URL HTTPS de portada adjuntada al payload RPC.');
        } else {
            logDiscordArtworkStatus('no-cover', 'No se recibió una URL de portada para esta canción.');
        }
        if (duration > currentTime) {
            const startTimestamp = Date.now() - currentTime * 1000;
            activity.timestamps = {
                start: startTimestamp,
                end: startTimestamp + duration * 1000
            };
        }
        if (revision !== discordPresenceRevision || client !== discordRpcClient) return false;
        await client.request('SET_ACTIVITY', {
            pid: process.pid,
            activity
        });
        if (revision !== discordPresenceRevision || client !== discordRpcClient) return false;
        discordRpcLastError = null;
        discordRpcLastActivityAt = new Date().toISOString();
        logDiscordRpc('Presencia actualizada (reproduciendo).');
        return true;
    } catch (error) {
        if (revision !== discordPresenceRevision || client !== discordRpcClient) return false;
        discordRpcLastError = error.message || String(error);
        logDiscordRpc(`Error al actualizar la presencia: ${discordRpcLastError}`);
        return false;
    }
}

function publishDiscordPresence() {
    if (!discordRpcReady || !discordRpcClient) return Promise.resolve(false);
    return publishDiscordPresenceSnapshot(pendingDiscordPresence, discordPresenceRevision);
}

function connectDiscordRpc() {
    if (isQuitting || !discordRpcClientId) return;
    const client = new DiscordRPC.Client({ transport: 'ipc' });
    discordRpcClient = client;
    discordRpcReady = false;
    client.transport.on('message', message => {
        if (message.evt === 'ERROR') {
            logDiscordRpc(`Discord rechazó el estado RPC: ${message.data?.message || 'error sin detalle'}.`);
            return;
        }
        if (message.evt !== 'ACTIVITY_UPDATE') return;
        const activity = message.data?.activity || message.data?.data?.activity || message.data;
        const storedImage = activity?.assets?.large_image;
        if (typeof storedImage === 'string') {
            logDiscordRpc(`Discord envió una actualización con imagen (${storedImage.startsWith('mp:external/') ? 'mp:external' : 'otro formato'}).`);
        } else if (message.data?.activity || message.data?.data?.activity) {
            logDiscordRpc('Discord envió una actualización de actividad sin large_image.');
        }
    });

    client.on('ready', () => {
        if (discordRpcClient !== client) return;
        discordRpcReady = true;
        discordRpcLastError = null;
        logDiscordRpc('Conectado a Discord.');
        void publishDiscordPresence();
    });
    client.on('disconnected', () => {
        if (discordRpcClient !== client) return;
        discordRpcReady = false;
        discordRpcClient = null;
        discordRpcLastError = 'Discord cerró la conexión IPC.';
        logDiscordRpc(discordRpcLastError);
        scheduleDiscordRpcReconnect();
    });
    client.on('error', error => {
        discordRpcLastError = error.message || String(error);
        logDiscordRpc(`Error de conexión: ${discordRpcLastError}`);
        if (discordRpcClient !== client) return;
        discordRpcReady = false;
        discordRpcClient = null;
        scheduleDiscordRpcReconnect();
    });
    client.login({ clientId: discordRpcClientId }).catch(error => {
        discordRpcLastError = error.message || String(error);
        logDiscordRpc(`No se pudo conectar; se reintentará: ${discordRpcLastError}`);
        if (discordRpcClient !== client) return;
        discordRpcReady = false;
        discordRpcClient = null;
        scheduleDiscordRpcReconnect();
    });
}

function startDiscordRpc() {
    try {
        const configuration = readApplicationConfiguration();
        const clientId = process.env.DISCORD_CLIENT_ID || configuration.DISCORD_CLIENT_ID || '';
        if (!/^\d{17,20}$/.test(clientId)) {
            discordRpcLastError = 'DISCORD_CLIENT_ID falta o no tiene un formato válido.';
            logDiscordRpc(discordRpcLastError);
            return;
        }
        discordRpcClientId = clientId;
        DiscordRPC.register(clientId);
        logDiscordRpc('Application ID leído desde la configuración.');
        connectDiscordRpc();
    } catch (error) {
        discordRpcLastError = error.message || String(error);
        logDiscordRpc(`No se pudo iniciar la integración: ${discordRpcLastError}`);
    }
}

ipcMain.handle('amgc:download-youtube', async (
    event,
    ytLink,
    fileName,
    saveLocally = false,
    progressId = ''
) => {
    if (!isTrustedSender(event)) throw new Error('Origen no autorizado para usar el descargador local.');
    if (progressId && !/^[a-zA-Z0-9_-]{1,100}$/.test(progressId)) {
        throw new Error('El identificador de progreso no es válido.');
    }
    let url;
    try {
        url = new URL(String(ytLink || ''));
    } catch {
        throw new Error('El enlace de YouTube no es válido.');
    }
    const hostname = url.hostname.replace(/^www\./, '').toLowerCase();
    if (!['youtube.com', 'm.youtube.com', 'youtu.be'].includes(hostname)) {
        throw new Error('El enlace de YouTube no es válido.');
    }

    const downloaderOrigin = await startLocalDownloader();
    const response = await fetch(`${downloaderOrigin}/desktop/yt-download`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Desktop-Download-Key': desktopDownloadKey
        },
        body: JSON.stringify({
            ytLink: url.href,
            fileName,
            saveLocally,
            ...(progressId ? { progressId } : {})
        })
    });
    if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(result?.error || `El descargador local respondió ${response.status}.`);
    }
    if (saveLocally) {
        const result = await response.json().catch(() => null);
        if (typeof result?.title !== 'string') {
            throw new Error('El descargador local devolvió una respuesta incompleta.');
        }
        if (typeof result.fileName !== 'string' || typeof result.path !== 'string') {
            throw new Error('El descargador local devolvió una respuesta incompleta.');
        }
        if (!Number.isSafeInteger(result.audioSizeBytes) || result.audioSizeBytes < 0) {
            throw new Error('El descargador local devolvió un tamaño de audio no válido.');
        }
        if (progressId) {
            publishYoutubeDownloadProgress({
                requestId: progressId,
                phase: 'processing',
                percent: 100,
                audioSizeBytes: result.audioSizeBytes
            });
        }
        return result;
    }
    const encodedTitle = response.headers.get('x-amgc-audio-title');
    const contentLength = Number(response.headers.get('content-length'));
    if (!encodedTitle || !Number.isSafeInteger(contentLength) || contentLength <= 0 || contentLength > 100 * 1024 * 1024) {
        throw new Error('El descargador local devolvió una respuesta incompleta.');
    }
    let title;
    try {
        title = decodeURIComponent(encodedTitle);
    } catch {
        throw new Error('El descargador local devolvió un título no válido.');
    }
    const audio = Buffer.from(await response.arrayBuffer());
    if (audio.length !== contentLength) {
        throw new Error('La descarga local de audio llegó incompleta.');
    }
    if (progressId) {
        publishYoutubeDownloadProgress({
            requestId: progressId,
            phase: 'uploading',
            percent: 100,
            audioSizeBytes: audio.length
        });
    }
    return {
        title,
        bytes: new Uint8Array(audio)
    };
});

ipcMain.handle('amgc:upload-youtube-song', async (event, {
    apiUrl,
    accessToken,
    ytLink,
    fileName,
    progressId,
    fields,
    cover
} = {}) => {
    if (!isTrustedSender(event)) throw new Error('Origen no autorizado para subir audio de YouTube.');
    if (progressId && !/^[a-zA-Z0-9_-]{1,100}$/.test(progressId)) {
        throw new Error('El identificador de progreso no es válido.');
    }
    let targetUrl;
    let youtubeUrl;
    try {
        targetUrl = new URL(String(apiUrl || ''));
        youtubeUrl = new URL(String(ytLink || ''));
    } catch {
        throw new Error('La dirección del servicio o el enlace de YouTube no es válido.');
    }
    if (targetUrl.protocol === 'amgc:' && targetUrl.hostname === 'app') {
        targetUrl = new URL('/api/songs', productionUrl);
    }
    const isLocalApi = ['localhost', '127.0.0.1'].includes(targetUrl.hostname)
        && ['http:', 'https:'].includes(targetUrl.protocol);
    if (
        targetUrl.pathname.replace(/\/+$/, '') !== '/api/songs'
        || targetUrl.search
        || targetUrl.hash
        || !(targetUrl.protocol === 'https:' && targetUrl.hostname === 'mmamgc.onrender.com')
            && !isLocalApi
    ) {
        throw new Error('El destino para subir la canción no está autorizado.');
    }
    const youtubeHost = youtubeUrl.hostname.replace(/^www\./, '').toLowerCase();
    if (!['youtube.com', 'm.youtube.com', 'youtu.be'].includes(youtubeHost)) {
        throw new Error('El enlace de YouTube no es válido.');
    }
    if (typeof accessToken !== 'string' || !accessToken.trim() || accessToken.length > 8192) {
        throw new Error('La sesión no está disponible para subir la canción.');
    }
    if (!Array.isArray(fields) || fields.length > 50) {
        throw new Error('Los datos de la canción no son válidos.');
    }

    const formFields = [];
    for (const entry of fields) {
        if (
            !Array.isArray(entry)
            || entry.length !== 2
            || typeof entry[0] !== 'string'
            || !/^[a-zA-Z0-9_-]{1,80}$/.test(entry[0])
            || typeof entry[1] !== 'string'
            || entry[1].length > 250000
            || ['mp3', 'cover', 'ytLink'].includes(entry[0])
        ) {
            throw new Error('Los datos de la canción no son válidos.');
        }
        formFields.push(entry);
    }
    if (cover && (
        typeof cover.name !== 'string'
        || typeof cover.type !== 'string'
        || !ArrayBuffer.isView(cover.bytes)
        || cover.bytes.byteLength > 10 * 1024 * 1024
    )) {
        throw new Error('La portada supera el tamaño permitido o no es válida.');
    }

    const downloaderOrigin = await startLocalDownloader();
    const downloadResponse = await fetch(`${downloaderOrigin}/desktop/yt-download`, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Desktop-Download-Key': desktopDownloadKey
        },
        body: JSON.stringify({
            ytLink: youtubeUrl.href,
            fileName,
            saveLocally: false,
            ...(progressId ? { progressId } : {})
        })
    });
    if (!downloadResponse.ok) {
        const result = await downloadResponse.json().catch(() => null);
        throw new Error(result?.error || `El descargador local respondió ${downloadResponse.status}.`);
    }

    const encodedTitle = downloadResponse.headers.get('x-amgc-audio-title');
    const contentLength = Number(downloadResponse.headers.get('content-length'));
    if (
        !encodedTitle
        || !Number.isSafeInteger(contentLength)
        || contentLength <= 0
        || contentLength > 100 * 1024 * 1024
        || !downloadResponse.body
    ) {
        throw new Error('El descargador local devolvió una respuesta incompleta o demasiado grande.');
    }
    let title;
    try {
        title = decodeURIComponent(encodedTitle);
    } catch {
        throw new Error('El descargador local devolvió un título no válido.');
    }

    const temporaryDirectory = path.join(app.getPath('temp'), 'amgc-youtube-upload');
    const temporaryAudioPath = path.join(temporaryDirectory, `${randomBytes(16).toString('hex')}.mp3`);
    await mkdir(temporaryDirectory, { recursive: true });
    try {
        await pipeline(
            Readable.fromWeb(downloadResponse.body),
            createWriteStream(temporaryAudioPath, { flags: 'wx' })
        );
        const audioStats = await stat(temporaryAudioPath);
        if (audioStats.size !== contentLength || audioStats.size > 100 * 1024 * 1024) {
            throw new Error('La descarga local de audio llegó incompleta.');
        }

        const uploadForm = new FormData();
        for (const [fieldName, value] of formFields) uploadForm.append(fieldName, value);
        const requestedName = typeof fileName === 'string' && fileName.trim()
            ? fileName.trim().slice(0, 180)
            : `${title}.mp3`;
        uploadForm.append('fileName', requestedName);
        uploadForm.append(
            'mp3',
            await openAsBlob(temporaryAudioPath, { type: 'audio/mpeg' }),
            requestedName
        );
        if (cover) {
            uploadForm.append(
                'cover',
                new Blob([cover.bytes], { type: cover.type || 'application/octet-stream' }),
                cover.name.slice(0, 180)
            );
        }

        if (progressId) {
            publishYoutubeDownloadProgress({
                requestId: progressId,
                phase: 'uploading',
                percent: 100,
                audioSizeBytes: contentLength
            });
        }
        const controller = new AbortController();
        const uploadTimeout = setTimeout(() => controller.abort(), 120000);
        try {
            const uploadResponse = await fetch(targetUrl, {
                method: 'POST',
                headers: { Authorization: `Bearer ${accessToken}` },
                body: uploadForm,
                signal: controller.signal
            });
            const result = await uploadResponse.json().catch(() => null);
            return {
                success: uploadResponse.ok,
                status: uploadResponse.status,
                result
            };
        } catch (error) {
            if (controller.signal.aborted) {
                throw new Error('La subida de la canción tardó demasiado y se canceló.');
            }
            throw error;
        } finally {
            clearTimeout(uploadTimeout);
        }
    } finally {
        await rm(temporaryAudioPath, { force: true });
    }
});

ipcMain.handle('amgc:discord-presence', async (event, presence) => {
    if (!isTrustedSender(event)) throw new Error('Origen no autorizado para actualizar Discord.');
    if (!presence || typeof presence !== 'object'
        || typeof presence.songName !== 'string'
        || typeof presence.artist !== 'string'
        || typeof presence.isPlaying !== 'boolean'
        || !Number.isFinite(presence.currentTime)
        || !Number.isFinite(presence.duration)
        || (presence.largeImageUrl !== undefined && presence.largeImageUrl !== null
            && typeof presence.largeImageUrl !== 'string')
        || (presence.discordImageText !== undefined && typeof presence.discordImageText !== 'string')) {
        throw new Error('La información de reproducción para Discord no es válida.');
    }

    const songName = presence.songName.trim().slice(0, 128);
    const artist = presence.artist.trim().slice(0, 128) || 'Artista desconocido';
    const discordImageText = (presence.discordImageText === undefined ? 'amgc' : presence.discordImageText).trim();
    if (discordImageText.length > 128) throw new Error('El texto de portada para Discord no puede superar 128 caracteres.');
    if (!songName) throw new Error('La canción para Discord no puede estar vacía.');
    const duration = Math.max(0, Math.min(presence.duration, 86400));
    let largeImageUrl = null;
    if (presence.largeImageUrl) {
        if (presence.largeImageUrl.length > 2048) throw new Error('La URL de portada para Discord es demasiado larga.');
        let parsedImageUrl;
        try {
            parsedImageUrl = new URL(presence.largeImageUrl);
        } catch {
            throw new Error('La URL de portada para Discord no es válida.');
        }
        if (parsedImageUrl.protocol !== 'https:' || parsedImageUrl.username || parsedImageUrl.password) {
            throw new Error('La portada para Discord debe ser una URL HTTPS pública.');
        }
        largeImageUrl = parsedImageUrl.href;
    }
    pendingDiscordPresence = {
        songName,
        artist,
        currentTime: Math.max(0, Math.min(presence.currentTime, duration)),
        duration,
        isPlaying: presence.isPlaying,
        largeImageUrl,
        discordImageText
    };
    discordPresenceRevision += 1;
    const published = await publishDiscordPresence();
    if (!discordRpcReady) logDiscordRpc('La interfaz envió el estado, pero Discord aún no está conectado.');
    return {
        configured: Boolean(discordRpcClientId),
        connected: discordRpcReady,
        published,
        lastError: discordRpcLastError,
        lastActivityAt: discordRpcLastActivityAt
    };
});

ipcMain.handle('amgc:discord-status', event => {
    if (!isTrustedSender(event)) throw new Error('Origen no autorizado para consultar Discord.');
    return {
        configured: Boolean(discordRpcClientId),
        connected: discordRpcReady,
        lastError: discordRpcLastError,
        lastActivityAt: discordRpcLastActivityAt
    };
});

ipcMain.handle('amgc:device-name', event => {
    if (!isTrustedSender(event)) throw new Error('Origen no autorizado para consultar el nombre del equipo.');
    return hostname();
});

ipcMain.handle('amgc:open-local-mp3-folder', async event => {
    if (!isTrustedSender(event)) throw new Error('Origen no autorizado para abrir esta carpeta.');
    const directory = getLocalMp3Directory();
    await mkdir(directory, { recursive: true });
    const errorMessage = await shell.openPath(directory);
    if (errorMessage) throw new Error(`No se pudo abrir la carpeta de MP3: ${errorMessage}`);
    return directory;
});

async function openExternalUrl(value) {
    try {
        const url = new URL(value);
        if (url.protocol === 'https:' || url.protocol === 'http:') {
            await shell.openExternal(url.href);
        }
    } catch (error) {
        console.error('No se pudo abrir el enlace externo.', error);
    }
}

function createMainWindow() {
    const window = new BrowserWindow({
        width: 1280,
        height: 820,
        minWidth: 800,
        minHeight: 600,
        backgroundColor: '#000000',
        autoHideMenuBar: true,
        webPreferences: {
            preload: path.join(app.getAppPath(), 'electron', 'preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true
        }
    });
    mainWindow = window;

    updateTaskbarButtons(window, false);

    window.webContents.session.webRequest.onBeforeRequest({
        urls: [
            `${legacyStorageOrigin}/*`,
            'https://drive.google.com/*',
            'https://drive.usercontent.google.com/*',
            'https://drive.googleusercontent.com/*'
        ]
    }, (details, callback) => {
        if (legacyStorageMigrationWindow?.webContents.id === details.webContentsId) {
            callback({ cancel: details.resourceType !== 'mainFrame' });
            return;
        }
        const requestUrl = new URL(details.url);
        const isLegacyMediaUrl = requestUrl.origin === legacyStorageOrigin
            && requestUrl.pathname.startsWith('/api/media/');
        const isDirectDriveMediaUrl = details.resourceType === 'media'
            && [
                'drive.google.com',
                'drive.usercontent.google.com',
                'drive.googleusercontent.com'
            ].includes(requestUrl.hostname);
        if (!isLegacyMediaUrl && !isDirectDriveMediaUrl) {
            callback({});
            return;
        }
        if (details.method !== 'GET') {
            callback({});
            return;
        }

        const fileId = isLegacyMediaUrl
            ? requestUrl.pathname.split('/').pop()
            : requestUrl.searchParams.get('id')
                || requestUrl.pathname.match(/\/d\/([\w-]+)/)?.[1];
        if (!/^[\w-]{25,}$/.test(fileId || '')) {
            callback({});
            return;
        }

        void startLocalDownloader().then(downloaderOrigin => {
            const mediaUrl = new URL(
                `/desktop/media/${encodeURIComponent(fileId)}`,
                downloaderOrigin
            );
            mediaUrl.searchParams.set('key', desktopDownloadKey);
            if (isLegacyMediaUrl && details.resourceType === 'image') {
                mediaUrl.searchParams.set('thumbnail', '1');
            }
            if (details.resourceType === 'media'
                || requestUrl.searchParams.get('amgcMediaType') === 'audio') {
                mediaUrl.searchParams.set('mediaType', 'audio');
            }
            callback({
                redirectURL: mediaUrl.href
            });
        }).catch(error => {
            const isAudioRequest = details.resourceType === 'media'
                || requestUrl.searchParams.get('amgcMediaType') === 'audio';
            if (isAudioRequest) {
                console.error('El servicio multimedia local no está disponible; se cancela la solicitud de audio para evitar una descarga directa no reproducible.', error);
                callback({ cancel: true });
                return;
            }
            const fallbackUrl = details.resourceType === 'image'
                ? new URL('https://drive.google.com/thumbnail')
                : new URL('https://drive.google.com/uc');
            if (details.resourceType === 'image') {
                fallbackUrl.searchParams.set('sz', 'w160');
            } else {
                fallbackUrl.searchParams.set('export', 'download');
            }
            fallbackUrl.searchParams.set('id', fileId);
            console.error('El servicio multimedia local no está disponible; se omite Render y se usa Google Drive.', error);
            callback({ redirectURL: fallbackUrl.href });
        });
    });
    window.webContents.session.webRequest.onHeadersReceived({
        urls: [`${legacyStorageOrigin}/*`]
    }, (details, callback) => {
        if (
            legacyStorageMigrationWindow?.webContents.id === details.webContentsId
            && details.resourceType === 'mainFrame'
        ) {
            const responseHeaders = { ...details.responseHeaders };
            Object.keys(responseHeaders).forEach(header => {
                if (header.toLowerCase() === 'content-security-policy') delete responseHeaders[header];
            });
            responseHeaders['Content-Security-Policy'] = [
                "default-src 'none'; script-src 'none'; script-src-elem 'none';"
            ];
            callback({ responseHeaders });
            return;
        }
        callback({ responseHeaders: details.responseHeaders });
    });

    window.webContents.setWindowOpenHandler(({ url }) => {
        void openExternalUrl(url);
        return { action: 'deny' };
    });

    window.webContents.on('will-navigate', (event, targetUrl) => {
        if (trustedOrigins.has(getUrlOrigin(targetUrl))) return;
        event.preventDefault();
        void openExternalUrl(targetUrl);
    });

    window.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
        if (isMainFrame) {
            console.error(`No se pudo cargar ${validatedUrl}: ${errorDescription} (${errorCode}).`);
        }
    });
    window.on('closed', () => {
        if (mainWindow === window) mainWindow = null;
        if (legacyStorageMigrationWindow && !legacyStorageMigrationWindow.isDestroyed()) {
            legacyStorageMigrationWindow.close();
        }
        pendingLegacyStorageTransfers.forEach(transfer => {
            clearTimeout(transfer.timeout);
            transfer.reject(new Error('La ventana principal de AMGC se cerró durante la migración.'));
        });
        pendingLegacyStorageTransfers.clear();
    });

    void window.loadURL(appUrl);
    return window;
}

app.whenReady().then(async () => {
    if (!hasSingleInstanceLock) {
        app.quit();
        return;
    }
    const frontendDirectory = path.join(app.getAppPath(), 'dist');
    await protocol.handle(localFrontendScheme, async request => {
        let requestedPath;
        try {
            const requestUrl = new URL(request.url);
            if (requestUrl.hostname !== 'app' || !['GET', 'HEAD'].includes(request.method)) {
                return new Response('Not found', { status: 404 });
            }
            requestedPath = decodeURIComponent(requestUrl.pathname === '/' ? '/index.html' : requestUrl.pathname);
        } catch {
            return new Response('Not found', { status: 404 });
        }

        const filePath = path.resolve(frontendDirectory, `.${requestedPath}`);
        const relativePath = path.relative(frontendDirectory, filePath);
        if (
            relativePath === '..'
            || relativePath.startsWith(`..${path.sep}`)
            || path.isAbsolute(relativePath)
        ) {
            return new Response('Forbidden', { status: 403 });
        }
        try {
            return await net.fetch(pathToFileURL(filePath).href);
        } catch (error) {
            console.error(`No se pudo servir el recurso local ${requestedPath}.`, error);
            return new Response('Not found', { status: 404 });
        }
    });
    startDiscordRpc();
    void startLocalDownloader().catch(error => {
        console.error('El descargador local de YouTube no está disponible.', error);
    });
    createMainWindow();
    initializeDesktopUpdates();
    app.on('activate', () => {
        if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
});

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
    isQuitting = true;
    if (discordRpcReconnectTimer) clearTimeout(discordRpcReconnectTimer);
    if (discordRpcReady) void discordRpcClient?.clearActivity().catch(error => {
        console.warn('[Discord RPC] No se pudo borrar la presencia al cerrar.', error);
    });
    downloaderProcess?.kill();
});

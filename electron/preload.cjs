const { contextBridge, ipcRenderer } = require('electron');

const updateStateListener = (_event, state) => {
    updateStateCallback?.(state);
};
let updateStateCallback = null;
const taskbarControlListener = (_event, action) => {
    taskbarControlCallback?.(action);
};
let taskbarControlCallback = null;
let legacyStorageCallback = null;
const queuedLegacyStorageMessages = [];

function requestDesktopAuthSession(channel, sessionData) {
    const response = ipcRenderer.sendSync(channel, sessionData);
    if (!response?.success) {
        throw new Error(response?.error || 'No se pudo acceder a la sesión guardada.');
    }
    return response.value;
}

async function handleLegacyStorageMessage(message) {
    if (!legacyStorageCallback) {
        queuedLegacyStorageMessages.push(message);
        return;
    }
    let errorMessage = '';
    try {
        await legacyStorageCallback(message.payload);
    } catch (error) {
        errorMessage = error?.message || 'No se pudo importar un registro de la caché anterior.';
        console.error('Falló la importación de un registro offline anterior.', error);
    }
    await ipcRenderer.invoke('amgc:legacy-storage-ack', message.transferId, errorMessage);
}

ipcRenderer.on('amgc:legacy-storage-record', (_event, message) => {
    void handleLegacyStorageMessage(message);
});
ipcRenderer.on('amgc:legacy-storage-error', (_event, message) => {
    if (legacyStorageCallback) {
        void Promise.resolve(legacyStorageCallback({ type: 'error', message }))
            .catch(error => console.error('No se pudo mostrar el error de migración offline.', error));
    }
});

contextBridge.exposeInMainWorld('amgcDesktop', {
    isDesktopApp: true,
    getSavedAuthSession: () => requestDesktopAuthSession('amgc:auth-session:get'),
    saveAuthSession: sessionData => requestDesktopAuthSession('amgc:auth-session:save', sessionData),
    clearSavedAuthSession: () => requestDesktopAuthSession('amgc:auth-session:clear'),
    startLegacyStorageMigration: () => ipcRenderer.invoke('amgc:legacy-storage-start'),
    subscribeLegacyStorageMigration: callback => {
        legacyStorageCallback = callback;
        queuedLegacyStorageMessages.splice(0).forEach(message => {
            void handleLegacyStorageMessage(message);
        });
        return () => {
            if (legacyStorageCallback === callback) legacyStorageCallback = null;
        };
    },
    downloadYoutubeAudio: (ytLink, fileName, saveLocally = false, progressId = '') => ipcRenderer.invoke(
        'amgc:download-youtube',
        ytLink,
        fileName,
        saveLocally,
        progressId
    ),
    uploadYoutubeSong: payload => ipcRenderer.invoke('amgc:upload-youtube-song', payload),
    subscribeYoutubeDownloadProgress: callback => {
        const listener = (_event, progress) => callback(progress);
        ipcRenderer.on('amgc:youtube-download-progress', listener);
        return () => ipcRenderer.removeListener('amgc:youtube-download-progress', listener);
    },
    getDeviceName: () => ipcRenderer.invoke('amgc:device-name'),
    setDiscordPresence: presence => ipcRenderer.invoke('amgc:discord-presence', presence),
    getDiscordPresenceStatus: () => ipcRenderer.invoke('amgc:discord-status'),
    getUpdateState: () => ipcRenderer.invoke('amgc:update:get-state'),
    checkForUpdates: () => ipcRenderer.invoke('amgc:update:check'),
    downloadUpdate: () => ipcRenderer.invoke('amgc:update:download'),
    installUpdate: () => ipcRenderer.invoke('amgc:update:install'),
    subscribeUpdateState: callback => {
        updateStateCallback = callback;
        ipcRenderer.removeListener('amgc:update-state', updateStateListener);
        ipcRenderer.on('amgc:update-state', updateStateListener);
    },
    unsubscribeUpdateState: () => {
        updateStateCallback = null;
        ipcRenderer.removeListener('amgc:update-state', updateStateListener);
    },
    subscribeTaskbarControls: callback => {
        taskbarControlCallback = callback;
        ipcRenderer.removeListener('amgc:taskbar-control', taskbarControlListener);
        ipcRenderer.on('amgc:taskbar-control', taskbarControlListener);
    },
    unsubscribeTaskbarControls: () => {
        taskbarControlCallback = null;
        ipcRenderer.removeListener('amgc:taskbar-control', taskbarControlListener);
    },
    setTaskbarPlaybackState: isPlaying => ipcRenderer.send(
        'amgc:taskbar-playback-state',
        Boolean(isPlaying)
    ),
    saveYoutubeAudioLocally: (ytLink, fileName, progressId = '') => ipcRenderer.invoke(
        'amgc:download-youtube',
        ytLink,
        fileName,
        true,
        progressId
    ),
    openLocalMp3Folder: () => ipcRenderer.invoke('amgc:open-local-mp3-folder')
});

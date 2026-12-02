const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('amgcStorageMigration', {
    transferLegacyStorage: payload => ipcRenderer.invoke('amgc:legacy-storage-transfer', payload)
});

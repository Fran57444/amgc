const { contextBridge, ipcRenderer } = require('electron');

const stateListener = (_event, state) => {
    stateCallback?.(state);
};
let stateCallback = null;

contextBridge.exposeInMainWorld('amgcUpdateProgress', {
    subscribe: callback => {
        stateCallback = callback;
        ipcRenderer.removeListener('amgc:update-progress:state', stateListener);
        ipcRenderer.on('amgc:update-progress:state', stateListener);
    },
    unsubscribe: () => {
        stateCallback = null;
        ipcRenderer.removeListener('amgc:update-progress:state', stateListener);
    }
});

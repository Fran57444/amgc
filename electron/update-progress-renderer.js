const statusElement = document.getElementById('update-status');
const progressFill = document.getElementById('progress-fill');
const progressLabel = document.getElementById('progress-label');
const logElement = document.getElementById('update-log');
const logoElement = document.getElementById('amgc-logo');
let renderedLog = '';

const statusText = state => {
    if (state.error) return 'Falló la actualización. Consulta el registro.';
    if (state.status === 'downloading') return `Descargando versión ${state.version}...`;
    if (state.status === 'downloaded') return 'Descarga verificada. Preparando la instalación...';
    if (state.status === 'installing') return `Instalando versión ${state.version}...`;
    if (state.status === 'available') return `Versión ${state.version} disponible.`;
    return 'Preparando actualización...';
};

window.amgcUpdateProgress.subscribe(state => {
    if (state.iconDataUrl) {
        logoElement.src = state.iconDataUrl;
        logoElement.hidden = false;
    }
    statusElement.textContent = statusText(state);
    statusElement.dataset.error = String(Boolean(state.error));
    const progress = Math.max(0, Math.min(100, Number(state.progress) || 0));
    progressFill.style.width = `${progress}%`;
    progressFill.style.backgroundColor = state.error ? '#e64b4b' : '#a855f7';
    progressLabel.textContent = `${progress}%`;

    const nextLog = Array.isArray(state.logHistory) ? state.logHistory.join('\n') : '';
    if (nextLog !== renderedLog) {
        const wasAtBottom = logElement.scrollHeight - logElement.scrollTop - logElement.clientHeight < 24;
        logElement.textContent = nextLog;
        renderedLog = nextLog;
        if (wasAtBottom) logElement.scrollTop = logElement.scrollHeight;
    }
});

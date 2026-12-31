const monitorUrl = String(import.meta.env.VITE_MONITOR_URL || '').trim().replace(/\/+$/, '');
const reportedKeys = new Map();

function reportProgramError(message, details = {}) {
    if (!monitorUrl) return;
    const key = `${message}:${details.url || ''}:${details.status || ''}`;
    const previousAt = reportedKeys.get(key) || 0;
    if (Date.now() - previousAt < 5000) return;
    reportedKeys.set(key, Date.now());
    const payload = JSON.stringify({
        message,
        source: details.source || 'amgc-program',
        stack: details.stack,
        url: details.url,
        userAgent: navigator.userAgent,
        metadata: details
    });
    try {
        navigator.sendBeacon(`${monitorUrl}/api/program-error`, new Blob([payload], {
            type: 'application/json'
        }));
    } catch {
        fetch(`${monitorUrl}/api/program-error`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
            keepalive: true
        }).catch(() => {});
    }

}

function reportRenderActivity(source, details = {}) {
    if (!monitorUrl) return;
    const payload = JSON.stringify({
        source,
        path: details.url || '',
        method: details.method || 'GET',
        metadata: details
    });
    try {
        navigator.sendBeacon(`${monitorUrl}/api/activity`, new Blob([payload], {
            type: 'application/json'
        }));
    } catch {
        fetch(`${monitorUrl}/api/activity`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
            keepalive: true
        }).catch(() => {});
    }
}

if (monitorUrl) {
    window.addEventListener('error', event => {
        reportProgramError(event.message || 'Error global', {
            source: event.filename,
            stack: event.error?.stack,
            url: event.filename,
            line: event.lineno,
            column: event.colno
        });
    });
    window.addEventListener('unhandledrejection', event => {
        const reason = event.reason;
        reportProgramError(reason?.message || String(reason || 'Promesa rechazada'), {
            source: 'unhandledrejection',
            stack: reason?.stack
        });
    });
}

export { reportProgramError, reportRenderActivity };

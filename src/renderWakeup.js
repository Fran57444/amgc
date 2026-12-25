export function startRenderWakeupMonitor(apiUrl, {
    enabled = true,
    requireHealthyStatus = false,
    retryOnFailure = true,
    healthCheckTimeoutMs = 12000,
    readinessTimeoutMs = 0,
    popupMode = 'status'
} = {}) {
    const inactiveMonitor = {
        checkNow: () => Promise.resolve(true),
        markUnavailable() {},
        stop() {},
        waitUntilReady: () => Promise.resolve(true)
    };
    if (!enabled) return inactiveMonitor;

    const popup = document.getElementById('render-wakeup-popup');
    const title = document.getElementById('render-wakeup-popup-title');
    if (!popup || (popupMode !== 'spinnerOnly' && !title)) return inactiveMonitor;
    const spinnerOnly = popupMode === 'spinnerOnly';
    if (spinnerOnly) popup.classList.add('spinner-only');

    const apiBase = new URL(apiUrl, window.location.href);
    if (['localhost', '127.0.0.1'].includes(apiBase.hostname)) return inactiveMonitor;
    const healthUrl = new URL('/healthz', apiBase).href;
    let stopped = false;
    let ready = false;
    let unavailable = false;
    let inFlightController = null;
    let slowTimer = null;
    let timeoutTimer = null;
    let retryTimer = null;
    let hideTimer = null;
    const waiters = new Set();

    const resolveWaiters = connected => {
        waiters.forEach(resolve => resolve(connected));
        waiters.clear();
    };
    const show = nextTitle => {
        if (hideTimer !== null) clearTimeout(hideTimer);
        hideTimer = null;
        if (title) title.textContent = nextTitle;
        popup.hidden = false;
        popup.classList.remove('error');
        popup.classList.add('active');
    };
    const hide = () => {
        popup.classList.remove('active');
        if (hideTimer !== null) clearTimeout(hideTimer);
        hideTimer = setTimeout(() => {
            if (!popup.classList.contains('active')) popup.hidden = true;
            hideTimer = null;
        }, 250);
    };
    const scheduleRetry = delay => {
        if (stopped || ready || retryTimer !== null) return;
        retryTimer = setTimeout(() => {
            retryTimer = null;
            void checkHealth();
        }, delay);
    };
    const markUnavailable = () => {
        ready = false;
        unavailable = true;
        if (retryTimer !== null) clearTimeout(retryTimer);
        retryTimer = null;
        inFlightController?.abort();
        if (title) title.textContent = 'Conexión inestable. Puedes reintentar o usar el modo offline.';
        if (spinnerOnly) hide();
        else {
            popup.hidden = false;
            popup.classList.add('active', 'error');
        }
        resolveWaiters(false);
    };
    const handleUnhealthyResponse = (message, retryDelay) => {
        if (spinnerOnly) hide();
        else show(message);
        if (retryOnFailure) {
            scheduleRetry(retryDelay);
        } else {
            unavailable = true;
            if (!spinnerOnly) popup.classList.add('error');
            resolveWaiters(false);
        }
    };
    const checkHealth = async () => {
        if (stopped || ready || inFlightController) return;
        if (!navigator.onLine) {
            unavailable = true;
            hide();
            resolveWaiters(false);
            return;
        }

        unavailable = false;
        const controller = new AbortController();
        inFlightController = controller;
        slowTimer = setTimeout(() => {
            show(spinnerOnly ? '' : 'Conectando con Render…');
        }, 1500);
        timeoutTimer = setTimeout(() => controller.abort(), healthCheckTimeoutMs);
        try {
            const response = await fetch(healthUrl, {
                cache: 'no-store',
                signal: controller.signal
            });
            if (
                response.ok
                || (!requireHealthyStatus && response.status < 500 && response.status !== 503)
            ) {
                ready = true;
                resolveWaiters(true);
                hide();
                return;
            }
            if (response.status === 503) {
                let health = null;
                try {
                    health = await response.json();
                } catch (error) {
                    console.warn('Render devolvió un estado de salud ilegible.', error);
                }
                if (health?.status === 'starting') {
                    handleUnhealthyResponse('Render se está iniciando…', 6000);
                } else {
                    handleUnhealthyResponse('Render aún no está disponible…', 6000);
                }
                return;
            }
            handleUnhealthyResponse('Render aún no está disponible…', 10000);
        } catch {
            if (stopped) return;
            if (!navigator.onLine) {
                unavailable = true;
                hide();
                resolveWaiters(false);
                return;
            }
            handleUnhealthyResponse(
                spinnerOnly
                    ? ''
                    : (retryOnFailure ? 'Conectando con Render…' : 'Render no está disponible. Puedes reintentar.'),
                10000
            );
        } finally {
            if (slowTimer !== null) clearTimeout(slowTimer);
            if (timeoutTimer !== null) clearTimeout(timeoutTimer);
            slowTimer = null;
            timeoutTimer = null;
            inFlightController = null;
            if (!stopped && !ready && retryOnFailure && navigator.onLine) scheduleRetry(0);
        }
    };
    const handleOnline = () => {
        if (retryTimer !== null) clearTimeout(retryTimer);
        retryTimer = null;
        unavailable = false;
        void checkHealth();
    };
    const handleOffline = () => {
        if (retryTimer !== null) clearTimeout(retryTimer);
        retryTimer = null;
        ready = false;
        unavailable = true;
        inFlightController?.abort();
        hide();
        resolveWaiters(false);
    };
    const checkNow = () => {
        if (stopped || !navigator.onLine) return Promise.resolve(false);
        if (retryTimer !== null) clearTimeout(retryTimer);
        retryTimer = null;
        unavailable = false;
        const readiness = waitUntilReady();
        void checkHealth();
        return readiness;
    };
    const waitUntilReady = signal => {
        if (signal?.aborted) {
            return Promise.reject(
                signal.reason || new DOMException('La solicitud fue cancelada.', 'AbortError')
            );
        }
        if (ready || unavailable || !navigator.onLine || stopped) return Promise.resolve(ready);
        return new Promise((resolve, reject) => {
            let readinessTimer = null;
            const finish = connected => {
                waiters.delete(finish);
                if (readinessTimer !== null) clearTimeout(readinessTimer);
                signal?.removeEventListener('abort', abort);
                resolve(connected);
            };
            const abort = () => {
                waiters.delete(finish);
                if (readinessTimer !== null) clearTimeout(readinessTimer);
                reject(signal.reason || new DOMException('La solicitud fue cancelada.', 'AbortError'));
            };
            waiters.add(finish);
            signal?.addEventListener('abort', abort, { once: true });
            if (readinessTimeoutMs > 0) {
                readinessTimer = setTimeout(() => finish(false), readinessTimeoutMs);
            }
            if (!navigator.onLine) finish(false);
        });
    };
    const stop = () => {
        stopped = true;
        if (retryTimer !== null) clearTimeout(retryTimer);
        if (slowTimer !== null) clearTimeout(slowTimer);
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
        if (hideTimer !== null) clearTimeout(hideTimer);
        inFlightController?.abort();
        resolveWaiters(false);
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('offline', handleOffline);
        popup.hidden = true;
        popup.classList.remove('active');
    };

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    void checkHealth();
    return { checkNow, markUnavailable, stop, waitUntilReady };
}

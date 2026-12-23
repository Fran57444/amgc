export function startRenderWakeupMonitor(apiUrl, {
    enabled = true,
    requireHealthyStatus = false
} = {}) {
    const inactiveMonitor = {
        stop() {},
        waitUntilReady: () => Promise.resolve(true)
    };
    if (!enabled) return inactiveMonitor;

    const popup = document.getElementById('render-wakeup-popup');
    const title = document.getElementById('render-wakeup-popup-title');
    if (!popup || !title) return inactiveMonitor;

    const apiBase = new URL(apiUrl, window.location.href);
    if (['localhost', '127.0.0.1'].includes(apiBase.hostname)) return inactiveMonitor;
    const healthUrl = new URL('/healthz', apiBase).href;
    let stopped = false;
    let ready = false;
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
        title.textContent = nextTitle;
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
    const checkHealth = async () => {
        if (stopped || ready || inFlightController) return;
        if (!navigator.onLine) {
            hide();
            resolveWaiters(false);
            return;
        }

        const controller = new AbortController();
        inFlightController = controller;
        slowTimer = setTimeout(() => {
            show('Conectando con Render…');
        }, 1500);
        timeoutTimer = setTimeout(() => controller.abort(), 12000);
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
                    show('Render se está iniciando…');
                } else {
                    show('Render aún no está disponible…');
                }
                scheduleRetry(6000);
                return;
            }
            show('Render aún no está disponible…');
            scheduleRetry(10000);
        } catch {
            if (stopped) return;
            if (!navigator.onLine) {
                hide();
                resolveWaiters(false);
                return;
            }
            show('Conectando con Render…');
            scheduleRetry(10000);
        } finally {
            if (slowTimer !== null) clearTimeout(slowTimer);
            if (timeoutTimer !== null) clearTimeout(timeoutTimer);
            slowTimer = null;
            timeoutTimer = null;
            inFlightController = null;
            if (!stopped && !ready && navigator.onLine) scheduleRetry(0);
        }
    };
    const handleOnline = () => {
        if (retryTimer !== null) clearTimeout(retryTimer);
        retryTimer = null;
        void checkHealth();
    };
    const handleOffline = () => {
        if (retryTimer !== null) clearTimeout(retryTimer);
        retryTimer = null;
        inFlightController?.abort();
        hide();
        resolveWaiters(false);
    };
    const waitUntilReady = signal => {
        if (signal?.aborted) {
            return Promise.reject(
                signal.reason || new DOMException('La solicitud fue cancelada.', 'AbortError')
            );
        }
        if (ready || !navigator.onLine || stopped) return Promise.resolve(ready);
        return new Promise((resolve, reject) => {
            const finish = connected => {
                waiters.delete(finish);
                signal?.removeEventListener('abort', abort);
                resolve(connected);
            };
            const abort = () => {
                waiters.delete(finish);
                reject(signal.reason || new DOMException('La solicitud fue cancelada.', 'AbortError'));
            };
            waiters.add(finish);
            signal?.addEventListener('abort', abort, { once: true });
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
    return { stop, waitUntilReady };
}

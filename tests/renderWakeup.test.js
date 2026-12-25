import assert from 'node:assert/strict';
import test from 'node:test';
import { startRenderWakeupMonitor } from '../src/renderWakeup.js';

function installMonitorEnvironment(fetchImpl) {
    const originalGlobals = ['document', 'fetch', 'navigator', 'window'].map(name => [
        name,
        Object.getOwnPropertyDescriptor(globalThis, name)
    ]);
    const listeners = new Map();
    const classes = new Set();
    const popup = {
        hidden: true,
        classList: {
            add: name => classes.add(name),
            contains: name => classes.has(name),
            remove: name => classes.delete(name)
        }
    };
    const title = { textContent: '' };
    Object.defineProperties(globalThis, {
        document: {
            configurable: true,
            value: {
                getElementById: id => id === 'render-wakeup-popup' ? popup : title
            }
        },
        fetch: { configurable: true, value: fetchImpl },
        navigator: { configurable: true, value: { onLine: true } },
        window: {
            configurable: true,
            value: {
                location: { href: 'https://mobile.example/' },
                addEventListener: (name, listener) => listeners.set(name, listener),
                removeEventListener: name => listeners.delete(name)
            }
        }
    });
    return {
        popup,
        title,
        listeners,
        restore() {
            originalGlobals.forEach(([name, descriptor]) => {
                if (descriptor) Object.defineProperty(globalThis, name, descriptor);
                else delete globalThis[name];
            });
        }
    };
}

test('Render readiness is released only after the health endpoint succeeds', async t => {
    let finishHealthCheck;
    const environment = installMonitorEnvironment(() => new Promise(resolve => {
        finishHealthCheck = resolve;
    }));
    const monitor = startRenderWakeupMonitor('https://mmamgc.onrender.com/api', {
        requireHealthyStatus: true
    });
    t.after(() => {
        monitor.stop();
        environment.restore();
    });
    const readiness = monitor.waitUntilReady();
    let readinessResolved = false;
    readiness.then(() => {
        readinessResolved = true;
    });

    finishHealthCheck({ ok: false, status: 503, json: async () => ({ status: 'starting' }) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(readinessResolved, false);
    assert.equal(environment.popup.hidden, false);
    assert.equal(environment.title.textContent, 'Render se está iniciando…');
});

test('Render readiness releases waiting requests when the app goes offline', async t => {
    const environment = installMonitorEnvironment(() => new Promise(() => {}));
    const monitor = startRenderWakeupMonitor('https://mmamgc.onrender.com/api', {
        requireHealthyStatus: true
    });
    t.after(() => {
        monitor.stop();
        environment.restore();
    });
    const readiness = monitor.waitUntilReady();

    globalThis.navigator.onLine = false;
    environment.listeners.get('offline')();

    assert.equal(await readiness, false);
});

test('Render readiness accepts a healthy response', async t => {
    const environment = installMonitorEnvironment(async () => ({ ok: true, status: 200 }));
    const monitor = startRenderWakeupMonitor('https://mmamgc.onrender.com/api', {
        requireHealthyStatus: true
    });
    t.after(() => {
        monitor.stop();
        environment.restore();
    });

    assert.equal(await monitor.waitUntilReady(), true);
});

test('Render readiness fails fast without repeatedly probing an unstable connection', async t => {
    let healthChecks = 0;
    const environment = installMonitorEnvironment(async () => {
        healthChecks += 1;
        return { ok: false, status: 503, json: async () => ({ status: 'starting' }) };
    });
    const monitor = startRenderWakeupMonitor('https://mmamgc.onrender.com/api', {
        requireHealthyStatus: true,
        retryOnFailure: false
    });
    t.after(() => {
        monitor.stop();
        environment.restore();
    });

    assert.equal(await monitor.waitUntilReady(), false);
    assert.equal(await monitor.waitUntilReady(), false);
    assert.equal(healthChecks, 1);
    assert.equal(environment.title.textContent, 'Render se está iniciando…');
});

test('Render readiness can be checked again after a user-requested retry', async t => {
    let healthChecks = 0;
    const environment = installMonitorEnvironment(async () => {
        healthChecks += 1;
        return healthChecks === 1
            ? { ok: false, status: 503, json: async () => ({ status: 'starting' }) }
            : { ok: true, status: 200 };
    });
    const monitor = startRenderWakeupMonitor('https://mmamgc.onrender.com/api', {
        requireHealthyStatus: true,
        retryOnFailure: false
    });
    t.after(() => {
        monitor.stop();
        environment.restore();
    });

    assert.equal(await monitor.waitUntilReady(), false);
    assert.equal(await monitor.checkNow(), true);
    assert.equal(healthChecks, 2);
});

test('Render readiness waiters time out when the health check stalls', async t => {
    const environment = installMonitorEnvironment(() => new Promise(() => {}));
    const monitor = startRenderWakeupMonitor('https://mmamgc.onrender.com/api', {
        requireHealthyStatus: true,
        retryOnFailure: false,
        readinessTimeoutMs: 5
    });
    t.after(() => {
        monitor.stop();
        environment.restore();
    });

    assert.equal(await monitor.waitUntilReady(), false);
});

test('Render readiness honors cancellation before the service responds', async t => {
    const environment = installMonitorEnvironment(() => new Promise(() => {}));
    const monitor = startRenderWakeupMonitor('https://mmamgc.onrender.com/api', {
        requireHealthyStatus: true
    });
    t.after(() => {
        monitor.stop();
        environment.restore();
    });
    const controller = new AbortController();
    const readiness = monitor.waitUntilReady(controller.signal);

    controller.abort();
    await assert.rejects(readiness, { name: 'AbortError' });
});

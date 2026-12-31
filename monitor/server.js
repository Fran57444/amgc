import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const monitorDirectory = path.dirname(fileURLToPath(import.meta.url));
const publicDirectory = path.join(monitorDirectory, 'public');
const appIcon = path.resolve(monitorDirectory, '..', 'public', 'chaos.ico');
const dataDirectory = process.env.MONITOR_DATA_DIR || path.join(monitorDirectory, 'data');
const logFile = path.join(dataDirectory, 'events.jsonl');
const target = (process.env.MONITOR_TARGET || 'https://mmamgc.onrender.com').replace(/\/+$/, '');
const authToken = String(process.env.MONITOR_AUTH_TOKEN || '').trim();
const monitorUsername = String(process.env.MONITOR_USERNAME || '').trim();
const monitorPassword = String(process.env.MONITOR_PASSWORD || '').trim();
let currentAuthToken = authToken;
let tokenRefreshPromise = null;
const port = Number(process.env.PORT || process.env.MONITOR_PORT || 3001);
const pollInterval = Math.max(5000, Number(process.env.MONITOR_POLL_INTERVAL_MS || 15000));
const autoCheck = process.env.MONITOR_AUTO_CHECK !== 'false';
const renderIdleMinutes = Math.max(1, Number(process.env.RENDER_FREE_IDLE_MINUTES || 15));
const maxEvents = Math.max(50, Number(process.env.MONITOR_MAX_EVENTS || 500));
const presenceFreshnessMs = Math.max(60000, Number(process.env.MONITOR_PRESENCE_FRESHNESS_MS || 120000));
const events = [];
const clients = new Set();
let latestCheck = null;
let latestRenderStatus = 'desconocido';
let lastKnownRenderActivityAt = null;
let lastActivitySource = 'sin actividad';

await fs.mkdir(dataDirectory, { recursive: true });

try {
    const stored = await fs.readFile(logFile, 'utf8');
    stored.trim().split('\n').filter(Boolean).slice(-maxEvents).forEach(line => {
        try {
            events.push(JSON.parse(line));
        } catch {
            // Ignore corrupt historical records.
        }
    });
} catch (error) {
    if (error.code !== 'ENOENT') console.error('No se pudo leer el historial del monitor:', error);
}

function addEvent(type, message, details = {}) {
    const event = {
        id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
        timestamp: new Date().toISOString(),
        type,
        message,
        details
    };
    events.push(event);
    while (events.length > maxEvents) events.shift();
    fs.appendFile(logFile, `${JSON.stringify(event)}\n`).catch(error => {
        console.error('No se pudo persistir el evento del monitor:', error);
    });
    const payload = `data: ${JSON.stringify(event)}\n\n`;
    for (const response of clients) response.write(payload);
    return event;
}

async function probe(name, url, options = {}) {
    const startedAt = performance.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs || 12000);
    try {
        const response = await fetch(url, {
            method: options.method || 'GET',
            headers: {
                'User-Agent': 'AMGC-Monitor/1.0',
                ...(options.headers || {})
            },
            signal: controller.signal,
            redirect: 'follow'
        });
        const durationMs = Math.round(performance.now() - startedAt);
        let body = '';
        try {
            body = await response.text();
        } catch {
            body = '';
        }

        let parsed = null;
        try {
            parsed = body ? JSON.parse(body) : null;
        } catch {
            parsed = null;
        }
        const routing = response.headers.get('x-render-routing') || '';
        const origin = response.headers.get('x-render-origin-server') || '';
        const ok = response.ok;
        const protectedAuthProbe = (name === 'API autenticada' || name === 'Presencia usuarios')
            && response.status === 401
            && parsed?.error === 'Debes iniciar sesión para continuar.';
        const data = {
            name,
            url,
            status: response.status,
            ok: ok || protectedAuthProbe,
            expectedUnauthorized: protectedAuthProbe,
            durationMs,
            routing,
            origin,
            body: parsed || body.slice(0, 500),
            checkedAt: new Date().toISOString()
        };
        if (ok) {
            lastKnownRenderActivityAt = data.checkedAt;
            lastActivitySource = `comprobación ${name}`;
        }
        if (!ok && !protectedAuthProbe) {
            addEvent('error', `${name} respondió ${response.status}`, data);
        } else {
            addEvent(
                protectedAuthProbe ? 'info' : 'success',
                protectedAuthProbe
                    ? `${name} protegida correctamente (${response.status})`
                    : `${name} respondió ${response.status}`,
                data
            );
        }
        return data;
    } catch (error) {
        const durationMs = Math.round(performance.now() - startedAt);
        const data = {
            name,
            url,
            status: 0,
            ok: false,
            durationMs,
            error: error.name === 'AbortError' ? 'Timeout' : error.message,
            checkedAt: new Date().toISOString()
        };
        addEvent('error', `${name} no pudo conectarse`, data);
        return data;
    } finally {
        clearTimeout(timeout);
    }
}

async function refreshAuthToken() {
    if (!currentAuthToken) return null;
    if (tokenRefreshPromise) return tokenRefreshPromise;
    tokenRefreshPromise = (async () => {
        try {
            const response = await fetch(`${target}/api/auth/desktop-session/refresh`, {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${currentAuthToken}`,
                    'X-AMGC-Client': 'desktop',
                    'User-Agent': 'AMGC-Monitor/1.0'
                }
            });
            if (!response.ok) return null;
            const payload = await response.json();
            if (typeof payload.token !== 'string' || !payload.token) return null;
            currentAuthToken = payload.token;
            addEvent('success', 'Token de monitor renovado', {
                checkedAt: new Date().toISOString()
            });
            return currentAuthToken;
        } catch (error) {
            addEvent('error', 'No se pudo renovar el token del monitor', {
                error: error.message
            });
            return null;
        } finally {
            tokenRefreshPromise = null;
        }
    })();
    return tokenRefreshPromise;
}

async function acquireAuthToken() {
    if (currentAuthToken) return currentAuthToken;
    if (!monitorUsername || !monitorPassword) return null;
    try {
        const response = await fetch(`${target}/api/auth/login`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'X-AMGC-Client': 'desktop',
                'User-Agent': 'AMGC-Monitor/1.0'
            },
            body: JSON.stringify({
                username: monitorUsername,
                password: monitorPassword
            })
        });
        if (!response.ok) return null;
        const payload = await response.json();
        if (typeof payload.token !== 'string' || !payload.token) return null;
        currentAuthToken = payload.token;
        addEvent('success', 'Sesión de monitor iniciada', {
            checkedAt: new Date().toISOString()
        });
        return currentAuthToken;
    } catch {
        return null;
    }
}

function isExpiredOrUnauthorized(check) {
    return check?.status === 401
        || Boolean(check?.body?.error && /expir|sesión|iniciar sesión/i.test(check.body.error));
}

async function runChecks() {
    addEvent('info', 'Comprobación iniciada', { target });
    await acquireAuthToken();
    const page = await probe('Página', `${target}/`);
    const health = await probe('Health', `${target}/healthz`);
    const activity = await probe('Actividad Render', `${target}/api/health`);
    const api = await probe('API pública', `${target}/api/songs`);
    let auth = await probe('API autenticada', `${target}/api/auth/me`, {
        headers: currentAuthToken
            ? { Authorization: `Bearer ${currentAuthToken}` }
            : undefined
    });
    if (isExpiredOrUnauthorized(auth)) {
        const renewedToken = await refreshAuthToken();
        if (renewedToken) {
            auth = await probe('API autenticada', `${target}/api/auth/me`, {
                headers: { Authorization: `Bearer ${renewedToken}` }
            });
        }
    }
    const presence = await probe('Presencia usuarios', `${target}/api/users/presence-summary`, {
        headers: currentAuthToken
            ? { Authorization: `Bearer ${currentAuthToken}` }
            : undefined
    });
    let presenceData = presence.body;
    const ownUser = typeof auth.body === 'string'
        ? (() => {
            try {
                return JSON.parse(auth.body);
            } catch {
                return {};
            }
        })()
        : auth.body || {};
    const realtimeConnections = Number(activity.body?.realtimeConnections) || 0;
    if (
        presence.ok
        && realtimeConnections > 0
        && ownUser._id
        && Array.isArray(presenceData?.onlineUsers)
        && !presenceData.onlineUsers.some(user => String(user._id) === String(ownUser._id))
    ) {
        presenceData = {
            ...presenceData,
            onlineCount: (presenceData.onlineCount || 0) + 1,
            onlineUsers: [
                ...presenceData.onlineUsers,
                {
                    _id: ownUser._id,
                    username: ownUser.username,
                    lastActive: ownUser.lastActive
                }
            ]
        };
        presence.source = 'active-realtime-socket';
        presence.body = presenceData;
        addEvent('info', 'Usuario asociado al socket marcado como conectado', {
            userId: ownUser._id,
            username: ownUser.username,
            realtimeConnections
        });
    }
    if (presence.status === 404 && auth.ok) {
        const friendCheck = await probe(
            'Presencia amigos',
            `${target}/api/users/friends/${encodeURIComponent(String(ownUser._id || ''))}`,
            {
                headers: currentAuthToken
                    ? { Authorization: `Bearer ${currentAuthToken}` }
                    : undefined
            }
        );
        const friends = Array.isArray(friendCheck.body) ? friendCheck.body : [];
        const presenceCutoff = Date.now() - presenceFreshnessMs;
        const isFreshOnline = user => (
            user?.isOnline === true
            && (!user.lastActive || Date.parse(user.lastActive) >= presenceCutoff)
        );
        const onlineUsers = [
            ...(realtimeConnections > 0 && isFreshOnline(ownUser) ? [ownUser] : []),
            ...friends.filter(isFreshOnline)
        ].filter((user, index, users) => (
            users.findIndex(candidate => String(candidate._id) === String(user._id)) === index
        ));
        presenceData = {
            onlineCount: onlineUsers.length,
            onlineUsers: onlineUsers.map(user => ({
                _id: user._id,
                username: user.username,
                lastActive: user.lastActive
            }))
        };
        presence.fallback = true;
        presence.status = friendCheck.ok ? 200 : friendCheck.status;
        presence.ok = friendCheck.ok;
        presence.body = presenceData;
        presence.source = realtimeConnections > 0
            ? 'health-realtime'
            : 'database-presence';
        addEvent(friendCheck.ok ? 'info' : 'warning', 'Presencia obtenida mediante endpoints existentes', {
            fallbackUrl: friendCheck.url,
            onlineCount: presenceData.onlineCount
        });
    }
    const socket = await probe('Socket.IO', `${target}/socket.io/?EIO=4&transport=polling`);
    const summary = {
        target,
        checkedAt: new Date().toISOString(),
        page,
        health,
        activity,
        api,
        auth,
        presence,
        socket
    };
    const checks = [page, health, activity, api, auth, presence, socket];
    const sleeping = checks.some(check => (
        check.status === 503
        && (
            check.routing === 'hibernate-wake-error'
            || (
                check.origin === ''
                && check.body === ''
                && check.durationMs >= 0
            )
        )
    ));
    const starting = checks.some(check => (
        check.status === 503
        && (
            String(check.body?.status || '').toLowerCase() === 'starting'
            || (
                check.origin === 'Render'
                && Boolean(check.body)
                && !check.routing
            )
        )
    ));
    const healthy = Boolean(health.ok || (page.ok && api.ok));
    const unavailable = checks.every(check => (
        !check.ok
        && check.status !== 429
        && check.status !== 401
        && check.status !== 403
    ));
    const onlineCount = Number(presenceData?.onlineCount);
    const hasOnlineUsers = Number.isFinite(onlineCount) && onlineCount > 0;
    const nextStatus = sleeping
        ? 'durmiendo'
        : starting
            ? 'encendiendo'
        : healthy
            ? 'encendido'
            : unavailable
                ? 'apagado'
                : 'encendiendo';
    latestCheck = summary;
    latestRenderStatus = nextStatus;
    summary.render = {
        status: nextStatus,
        hasOnlineUsers,
        onlineCount: Number.isFinite(onlineCount) ? onlineCount : null,
        onlineUsers: Array.isArray(presenceData?.onlineUsers)
            ? presenceData.onlineUsers
            : [],
        lastKnownActivityAt: lastKnownRenderActivityAt,
        lastActivitySource,
        estimatedSleepAt: lastKnownRenderActivityAt
            ? new Date(new Date(lastKnownRenderActivityAt).getTime() + renderIdleMinutes * 60000).toISOString()
            : null,
        idleMinutes: renderIdleMinutes,
        note: 'El temporizador es una estimación: Render puede recibir tráfico externo además del monitor.'
    };
    addEvent(
        nextStatus === 'encendido'
            ? 'success'
            : nextStatus === 'encendiendo'
                ? 'warning'
                : nextStatus === 'durmiendo'
                    ? 'warning'
                    : 'error',
        `Render: ${nextStatus}`,
        summary
    );
    broadcastState();
    return summary;
}

function sendJson(response, statusCode, value) {
    response.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store'
    });
    response.end(JSON.stringify(value));
}

function broadcastState() {
    const payload = `data: ${JSON.stringify({
        type: 'state',
        target,
        renderStatus: latestRenderStatus,
        latestCheck,
        renderIdleMinutes
    })}\n\n`;
    for (const response of clients) response.write(payload);
}

const server = http.createServer(async (request, response) => {
    const requestUrl = new URL(request.url, `http://${request.headers.host}`);
    if (request.method === 'OPTIONS') {
        response.writeHead(204, {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type'
        });
        response.end();
        return;
    }
    if (request.method === 'GET' && requestUrl.pathname === '/api/events') {
        response.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive'
        });
        response.write(`data: ${JSON.stringify({ type: 'snapshot', events })}\n\n`);
        clients.add(response);
        request.on('close', () => clients.delete(response));
        return;
    }
    if (request.method === 'GET' && requestUrl.pathname === '/api/state') {
        sendJson(response, 200, {
            target,
            pollInterval,
            autoCheck,
            renderStatus: latestRenderStatus,
            latestCheck,
            renderIdleMinutes,
            events
        });
        return;
    }
    if (request.method === 'POST' && requestUrl.pathname === '/api/activity') {
        let raw = '';
        for await (const chunk of request) {
            raw += chunk;
            if (raw.length > 100_000) {
                sendJson(response, 413, { error: 'Payload demasiado grande.' });
                return;
            }
        }
        try {
            const payload = JSON.parse(raw || '{}');
            const now = new Date().toISOString();
            lastKnownRenderActivityAt = now;
            lastActivitySource = String(payload.source || 'actividad externa');
            addEvent('activity', `Actividad registrada: ${lastActivitySource}`, {
                target,
                source: lastActivitySource,
                path: payload.path || '',
                method: payload.method || '',
                checkedAt: now
            });
            sendJson(response, 202, { accepted: true, checkedAt: now });
        } catch {
            sendJson(response, 400, { error: 'JSON inválido.' });
        }
        return;
    }
    if (request.method === 'POST' && requestUrl.pathname === '/api/check') {
        sendJson(response, 200, await runChecks());
        return;
    }
    if (request.method === 'POST' && requestUrl.pathname === '/api/wake') {
        addEvent('info', 'Despertar manual solicitado', { target });
        const startedAt = Date.now();
        const wakeProbe = await probe('Despertar Render', `${target}/healthz`, { timeoutMs: 30000 });
        if (!wakeProbe.ok) {
            const pageProbe = await probe('Despertar página', `${target}/`, { timeoutMs: 30000 });
            wakeProbe.pageStatus = pageProbe.status;
        }
        const data = await runChecks();
        addEvent(
            wakeProbe.ok ? 'success' : 'warning',
            wakeProbe.ok ? 'Render despertó correctamente' : 'Render sigue respondiendo con error',
            { durationMs: Date.now() - startedAt, wakeProbe, latestCheck: data }
        );
        sendJson(response, 200, data);
        return;
    }
    if (request.method === 'POST' && requestUrl.pathname === '/api/program-error') {
        let raw = '';
        for await (const chunk of request) {
            raw += chunk;
            if (raw.length > 100_000) {
                sendJson(response, 413, { error: 'Payload demasiado grande.' });
                return;
            }
        }
        try {
            const payload = JSON.parse(raw || '{}');
            addEvent('program-error', String(payload.message || 'Error del programa'), {
                source: payload.source,
                stack: payload.stack,
                url: payload.url,
                userAgent: payload.userAgent,
                metadata: payload.metadata
            });
            sendJson(response, 202, { accepted: true });
        } catch {
            sendJson(response, 400, { error: 'JSON inválido.' });
        }
        return;
    }
    if (request.method === 'GET' && requestUrl.pathname === '/healthz') {
        sendJson(response, 200, { status: 'ok', target, events: events.length });
        return;
    }
    if (request.method === 'GET' && requestUrl.pathname === '/favicon.ico') {
        try {
            const content = await fs.readFile(appIcon);
            response.writeHead(200, { 'Content-Type': 'image/x-icon', 'Cache-Control': 'public, max-age=86400' });
            response.end(content);
            return;
        } catch {
            sendJson(response, 404, { error: 'Icono no encontrado.' });
            return;
        }
    }
    const relativePath = requestUrl.pathname === '/' ? 'index.html' : requestUrl.pathname.replace(/^\/+/, '');
    const filePath = path.resolve(publicDirectory, relativePath);
    if (filePath !== publicDirectory && !filePath.startsWith(`${publicDirectory}${path.sep}`)) {
        sendJson(response, 403, { error: 'Ruta no permitida.' });
        return;
    }
    try {
        const content = await fs.readFile(filePath);
        const extension = path.extname(filePath);
        const contentTypes = {
            '.html': 'text/html; charset=utf-8',
            '.css': 'text/css; charset=utf-8',
            '.js': 'application/javascript; charset=utf-8'
        };
        response.writeHead(200, { 'Content-Type': contentTypes[extension] || 'application/octet-stream' });
        response.end(content);
    } catch {
        sendJson(response, 404, { error: 'No encontrado.' });
    }
});

server.listen(port, '0.0.0.0', () => {
    addEvent('info', `Monitor iniciado en puerto ${port}`, { target });
    void runChecks();
    if (autoCheck) setInterval(() => void runChecks(), pollInterval).unref();
});

server.on('error', error => {
    if (error.code === 'EADDRINUSE') {
        console.error(`El puerto ${port} ya está ocupado. Usa otro puerto con MONITOR_PORT, por ejemplo: MONITOR_PORT=3002 npm run monitor`);
        process.exitCode = 1;
        return;
    }
    console.error('No se pudo iniciar el monitor:', error);
    process.exitCode = 1;
});

const SPOTIFY_PAGE_SIZE = 50;
const TRACK_BATCH_SIZE = 1000;
const REQUEST_INTERVAL_MS = 250;
const RATE_LIMIT_RETRIES = 2;
const TRACK_FIELDS = 'items(track(id,name,duration_ms,is_local,artists(name),album(images(url)))),next,total';

function wait(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function getRetryDelay(response, retryCount) {
    const retryAfter = response.headers.get('retry-after');
    const retryAfterSeconds = Number(retryAfter);
    if (retryAfter !== null && Number.isFinite(retryAfterSeconds)) {
        return Math.min(30_000, Math.max(1000, retryAfterSeconds * 1000));
    }
    const retryAt = Date.parse(retryAfter || '');
    if (Number.isFinite(retryAt)) {
        return Math.min(30_000, Math.max(1000, retryAt - Date.now()));
    }
    return 1000 * (retryCount + 1);
}

async function requestSpotifyPage(offset, getAccessToken, refreshAccessToken) {
    let accessToken = await getAccessToken();
    let refreshed = false;
    let rateLimitRetries = 0;
    let networkRetries = 0;

    while (true) {
        let response;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15_000);
        try {
            const query = new URLSearchParams({
                limit: String(SPOTIFY_PAGE_SIZE),
                offset: String(offset),
                fields: TRACK_FIELDS
            });
            response = await fetch(`https://api.spotify.com/v1/me/tracks?${query}`, {
                headers: { Authorization: `Bearer ${accessToken}` },
                cache: 'no-store',
                signal: controller.signal
            });
        } catch (error) {
            clearTimeout(timeout);
            if (networkRetries >= 2) throw error;
            networkRetries += 1;
            await wait(500 * (2 ** networkRetries));
            continue;
        }
        clearTimeout(timeout);

        if (response.status === 401 && !refreshed) {
            await response.body?.cancel();
            accessToken = await refreshAccessToken();
            refreshed = true;
            continue;
        }
        if (response.status === 429 && rateLimitRetries < RATE_LIMIT_RETRIES) {
            await response.body?.cancel();
            const retryDelay = getRetryDelay(response, rateLimitRetries);
            rateLimitRetries += 1;
            await wait(retryDelay);
            continue;
        }
        if (!response.ok) {
            const result = await response.json().catch(() => null);
            if (response.status === 429) {
                const error = new Error('Spotify sigue limitando las solicitudes. Espera un momento y vuelve a intentarlo.');
                error.status = 429;
                error.code = 'SPOTIFY_RATE_LIMIT';
                throw error;
            }
            throw new Error(result?.error?.message || `Spotify respondió ${response.status}.`);
        }

        const result = await response.json();
        const items = Array.isArray(result.items) ? result.items : [];
        return {
            tracks: items.map(item => item.track).filter(track => track && !track.is_local).map(track => ({
                id: track.id,
                name: track.name,
                artist: track.artists?.map(artist => artist.name).filter(Boolean).join(', ') || 'Artista desconocido',
                primaryArtist: track.artists?.find(artist => artist?.name)?.name || '',
                duration: Math.max(0, Math.round((Number(track.duration_ms) || 0) / 1000)),
                coverUrl: track.album?.images?.[0]?.url || ''
            })).filter(track => track.id && track.name),
            total: Number(result.total) || 0,
            hasMore: Boolean(result.next),
            nextOffset: offset + items.length
        };
    }
}

export async function fetchSpotifyLikedTracksPage(offset, getAccessToken) {
    let refreshPromise = null;
    const refreshAccessToken = () => {
        if (!refreshPromise) {
            refreshPromise = Promise.resolve(getAccessToken(true));
        }
        return refreshPromise;
    };

    const tracks = [];
    let total = 0;
    let nextOffset = offset;
    let hasMore = true;

    for (
        let pageOffset = offset;
        pageOffset < offset + TRACK_BATCH_SIZE && hasMore;
        pageOffset += SPOTIFY_PAGE_SIZE
    ) {
        if (pageOffset > offset) await wait(REQUEST_INTERVAL_MS);
        const page = await requestSpotifyPage(pageOffset, getAccessToken, refreshAccessToken);
        tracks.push(...page.tracks);
        total = page.total;
        nextOffset = page.nextOffset;
        if (!page.hasMore) {
            hasMore = false;
        }
    }

    return { tracks, total, hasMore, nextOffset };
}

export function isSpotifyRateLimitError(error) {
    return error?.code === 'SPOTIFY_RATE_LIMIT'
        || error?.code === 'SPOTIFY_QUOTA_EXCEEDED'
        || /too many requests/i.test(error?.message || '');
}

export function isSpotifyDailyQuotaError(error) {
    const retryAfterMs = Number(error?.retryAfterMs);
    return error?.code === 'SPOTIFY_QUOTA_EXCEEDED'
        || (Number.isFinite(retryAfterMs) && retryAfterMs >= 60 * 60 * 1000);
}

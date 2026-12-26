export const SPOTIFY_LIKED_TRACKS_BATCH_SIZE = 1000;
export const SPOTIFY_LIKED_TRACKS_CHUNK_SIZE = 50;
export const SPOTIFY_LIKED_TRACKS_REQUEST_INTERVAL_MS = 250;
const MAX_RATE_LIMIT_RETRIES_PER_CHUNK = 2;
const MAX_RATE_LIMIT_WAIT_MS = 60_000;

function wait(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

export async function retrySpotifyLikedTracksChunk(fetchChunk, onWait, waitForRetry = wait) {
    let retries = 0;
    while (true) {
        try {
            return await fetchChunk();
        } catch (error) {
            const retryAfterMs = Number(error?.retryAfterMs);
            if (
                error?.code !== 'SPOTIFY_RATE_LIMIT'
                || retries >= MAX_RATE_LIMIT_RETRIES_PER_CHUNK
                || !Number.isFinite(retryAfterMs)
                || retryAfterMs <= 0
                || retryAfterMs > MAX_RATE_LIMIT_WAIT_MS
            ) {
                throw error;
            }
            onWait(retryAfterMs);
            await waitForRetry(retryAfterMs);
            retries += 1;
        }
    }
}

export async function fetchSpotifyLikedTracksBatch(offset, fetchChunk, onChunk) {
    let pageOffset = offset;
    let finalPage = null;
    const batchEndOffset = offset + SPOTIFY_LIKED_TRACKS_BATCH_SIZE;

    while (pageOffset < batchEndOffset) {
        if (pageOffset > offset) await wait(SPOTIFY_LIKED_TRACKS_REQUEST_INTERVAL_MS);
        const page = await fetchChunk(pageOffset);
        if (!Array.isArray(page?.tracks)) {
            throw new Error('Spotify devolvió una lista de canciones inválida.');
        }
        await onChunk(page, pageOffset);
        finalPage = page;
        if (!page.hasMore) break;

        const nextOffset = Number(page.nextOffset);
        if (!Number.isInteger(nextOffset) || nextOffset <= pageOffset) {
            throw new Error('Spotify no avanzó al cargar la lista. Inténtalo de nuevo.');
        }
        pageOffset = nextOffset;
    }

    return finalPage;
}

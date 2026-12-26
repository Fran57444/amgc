export const SPOTIFY_LIKED_TRACKS_BATCH_SIZE = 1000;
export const SPOTIFY_LIKED_TRACKS_CHUNK_SIZE = 50;

export async function fetchSpotifyLikedTracksBatch(offset, fetchChunk, onChunk) {
    let pageOffset = offset;
    let finalPage = null;
    const batchEndOffset = offset + SPOTIFY_LIKED_TRACKS_BATCH_SIZE;

    while (pageOffset < batchEndOffset) {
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

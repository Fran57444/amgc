import test from 'node:test';
import assert from 'node:assert/strict';
import {
    fetchSpotifyLikedTracksBatch,
    retrySpotifyLikedTracksChunk
} from '../src/spotifyLikes.js';

test('retries a Spotify rate limit after the server-requested delay', async () => {
    let attempts = 0;
    const waits = [];
    const result = await retrySpotifyLikedTracksChunk(
        async () => {
            attempts += 1;
            if (attempts === 1) {
                const error = new Error('Spotify rate limited this request.');
                error.code = 'SPOTIFY_RATE_LIMIT';
                error.retryAfterMs = 2500;
                throw error;
            }
            return { tracks: [{ id: 'one' }] };
        },
        milliseconds => waits.push(milliseconds),
        async milliseconds => waits.push(milliseconds)
    );

    assert.equal(attempts, 2);
    assert.deepEqual(waits, [2500, 2500]);
    assert.equal(result.tracks.length, 1);
});

test('does not retry a rate limit beyond the automatic wait cap', async () => {
    let attempts = 0;
    const error = Object.assign(new Error('Spotify rate limited this request.'), {
        code: 'SPOTIFY_RATE_LIMIT',
        retryAfterMs: 60_001
    });

    await assert.rejects(
        retrySpotifyLikedTracksChunk(async () => {
            attempts += 1;
            throw error;
        }, () => {}, async () => {}),
        error
    );
    assert.equal(attempts, 1);
});

test('loads a 1000-track batch as 50-track chunks and reports progress per chunk', async () => {
    const offsets = [];
    const progress = [];
    const result = await fetchSpotifyLikedTracksBatch(
        0,
        async offset => {
            offsets.push(offset);
            return {
                tracks: Array.from({ length: 50 }, (_value, index) => ({ id: `${offset + index}` })),
                total: 2500,
                hasMore: offset + 50 < 2500,
                nextOffset: offset + 50
            };
        },
        (_page, offset) => progress.push(offset)
    );

    assert.deepEqual(offsets, Array.from({ length: 20 }, (_value, index) => index * 50));
    assert.deepEqual(progress, offsets);
    assert.equal(result.nextOffset, 1000);
    assert.equal(result.hasMore, true);
});

test('keeps already delivered chunks when a later chunk fails', async () => {
    const deliveredOffsets = [];
    await assert.rejects(
        fetchSpotifyLikedTracksBatch(
            0,
            async offset => {
                if (offset >= 100) throw new Error('temporary failure');
                return {
                    tracks: Array.from({ length: 50 }, (_value, index) => ({ id: `${offset + index}` })),
                    total: 500,
                    hasMore: true,
                    nextOffset: offset + 50
                };
            },
            (_page, offset) => deliveredOffsets.push(offset)
        ),
        /temporary failure/
    );
    assert.deepEqual(deliveredOffsets, [0, 50]);
});

test('stops at the Spotify total without requesting empty chunks', async () => {
    const offsets = [];
    const result = await fetchSpotifyLikedTracksBatch(
        0,
        async offset => {
            offsets.push(offset);
            return {
                tracks: offset === 0 ? [{ id: 'one' }] : [],
                total: 1,
                hasMore: false,
                nextOffset: 1
            };
        },
        () => {}
    );

    assert.deepEqual(offsets, [0]);
    assert.equal(result.nextOffset, 1);
});

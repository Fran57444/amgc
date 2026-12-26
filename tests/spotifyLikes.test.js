import test from 'node:test';
import assert from 'node:assert/strict';
import {
    fetchSpotifyLikedTracksBatch,
    formatSpotifyQuotaWait,
    formatSpotifyWait,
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

test('does not automatically retry Spotify quota exhaustion', async () => {
    let attempts = 0;
    await assert.rejects(
        retrySpotifyLikedTracksChunk(async () => {
            attempts += 1;
            const error = new Error('Spotify quota exceeded');
            error.code = 'SPOTIFY_QUOTA_EXCEEDED';
            error.retryAfterMs = 33_144_000;
            throw error;
        }, () => {
            throw new Error('Quota errors must not schedule an automatic retry.');
        }),
        { code: 'SPOTIFY_QUOTA_EXCEEDED' }
    );
    assert.equal(attempts, 1);
});

test('formats long Spotify quota wait times without a unit-conversion loss', () => {
    assert.equal(formatSpotifyWait(33_144_000), '9 h 12 min 24 s');
    assert.equal(formatSpotifyWait(2000), '2 s');
    assert.equal(formatSpotifyQuotaWait(33_144_000), '9 horas 12 minutos');
});

test('loads 50-track chunks but delivers a complete 1000-track batch once', async () => {
    const offsets = [];
    const deliveredBatches = [];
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
        (page, offset) => deliveredBatches.push({ page, offset })
    );

    assert.deepEqual(offsets, Array.from({ length: 20 }, (_value, index) => index * 50));
    assert.equal(deliveredBatches.length, 1);
    assert.equal(deliveredBatches[0].offset, 0);
    assert.equal(deliveredBatches[0].page.tracks.length, 1000);
    assert.equal(result.tracks.length, 1000);
    assert.equal(result.nextOffset, 1000);
    assert.equal(result.hasMore, true);
});

test('does not deliver an incomplete batch when a later chunk fails', async () => {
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
    assert.deepEqual(deliveredOffsets, []);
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
    assert.deepEqual(result.tracks, [{ id: 'one' }]);
});

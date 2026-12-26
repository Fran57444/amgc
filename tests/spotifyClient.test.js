import test from 'node:test';
import assert from 'node:assert/strict';
import {
    fetchSpotifyLikedTracksPage,
    isSpotifyDailyQuotaError,
    isSpotifyRateLimitError
} from '../src/spotifyClient.js';

test('loads 1000 liked tracks sequentially while preserving the next offset', async t => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });

    const offsets = [];
    let activeRequests = 0;
    let maxActiveRequests = 0;
    globalThis.fetch = async url => {
        const offset = Number(new URL(url).searchParams.get('offset'));
        offsets.push(offset);
        activeRequests += 1;
        maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
        await new Promise(resolve => setTimeout(resolve, 5));
        activeRequests -= 1;

        return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            json: async () => ({
                items: Array.from({ length: 50 }, (_value, index) => ({
                    track: { id: `track-${offset + index}`, name: `Track ${offset + index}` }
                })),
                total: 2000,
                next: offset + 50 < 2000 ? 'next-page' : null
            })
        };
    };

    const page = await fetchSpotifyLikedTracksPage(0, async () => 'access-token');

    assert.deepEqual(offsets, Array.from({ length: 20 }, (_value, index) => index * 50));
    assert.equal(maxActiveRequests, 1);
    assert.equal(page.tracks.length, 1000);
    assert.equal(page.nextOffset, 1000);
    assert.equal(page.hasMore, true);
});

test('marks Spotify rate limits for quiet UI handling after bounded retries', async t => {
    const originalFetch = globalThis.fetch;
    t.after(() => {
        globalThis.fetch = originalFetch;
    });

    const attemptsByOffset = new Map();
    globalThis.fetch = async url => {
        const offset = Number(new URL(url).searchParams.get('offset'));
        const attempts = attemptsByOffset.get(offset) || 0;
        attemptsByOffset.set(offset, attempts + 1);
        if (offset !== 0) {
            return {
                ok: true,
                status: 200,
                headers: { get: () => null },
                json: async () => ({ items: [], total: 0, next: null })
            };
        }
        return {
            ok: false,
            status: 429,
            headers: { get: () => '0' },
            body: { cancel: async () => {} },
            json: async () => ({ error: { message: 'Too many requests' } })
        };
    };

    await assert.rejects(
        fetchSpotifyLikedTracksPage(0, async () => 'access-token'),
        error => {
            assert.match(error.message, /Spotify sigue limitando las solicitudes/);
            assert.doesNotMatch(error.message, /too many requests/i);
            assert.equal(isSpotifyRateLimitError(error), true);
            return true;
        }
    );
    assert.equal(attemptsByOffset.get(0), 3);
    assert.equal(isSpotifyRateLimitError({ status: 429, message: 'Too many requests' }), true);
    assert.equal(isSpotifyRateLimitError({ code: 'SPOTIFY_QUOTA_EXCEEDED' }), true);
    assert.equal(isSpotifyRateLimitError({ status: 429, message: 'Backend request failed' }), false);
    assert.equal(isSpotifyDailyQuotaError({ code: 'SPOTIFY_QUOTA_EXCEEDED' }), true);
    assert.equal(isSpotifyDailyQuotaError({ retryAfterMs: 33_144_000 }), true);
    assert.equal(isSpotifyDailyQuotaError({ retryAfterMs: 60_000 }), false);
});

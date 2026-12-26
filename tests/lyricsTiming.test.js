import test from 'node:test';
import assert from 'node:assert/strict';
import { getActiveLyricIndex, getLyricTransitionDuration } from '../src/lyricsTiming.js';
import { getPlaybackElapsedSeconds, markPlaybackReceived } from '../src/playbackActivity.js';

test('selects the current lyric exactly at its timestamp', () => {
    const lyrics = [{ time: 0, text: 'Primera' }, { time: 1.25, text: 'Segunda' }];

    assert.equal(getActiveLyricIndex(lyrics, 1.249), 0);
    assert.equal(getActiveLyricIndex(lyrics, 1.25), 1);
});

test('keeps untimed lyrics inactive and handles empty input', () => {
    assert.equal(getActiveLyricIndex([{ time: 0 }, { time: 0 }], 10), -1);
    assert.equal(getActiveLyricIndex([], 0), -1);
});

test('fits the lyric transition within a fraction of the remaining time before the next line', () => {
    const lyrics = [{ time: 2, text: 'Primera' }, { time: 2.2, text: 'Segunda' }];

    assert.equal(Math.round(getLyricTransitionDuration(lyrics, 0, 2.05, 620)), 53);
    assert.equal(Math.round(getLyricTransitionDuration(lyrics, 0, 2.05, 80)), 53);
    assert.equal(getLyricTransitionDuration(lyrics, 1, 2.2, 620), 620);
    assert.equal(getLyricTransitionDuration(lyrics, 0, 2.05, 620, true), 1);
});

test('uses the monotonic receipt time for live playback despite wall-clock drift', () => {
    const playback = {
        currentTime: 10,
        duration: 60,
        isPlaying: true,
        updatedAt: '2025-01-01T00:00:00.000Z'
    };
    markPlaybackReceived(playback, 1000);

    const pausedPlayback = { ...playback, isPlaying: false };
    markPlaybackReceived(pausedPlayback, 1000);

    assert.equal(getPlaybackElapsedSeconds(playback, true, 10_000_000_000, 2500), 11.5);
    assert.equal(getPlaybackElapsedSeconds(pausedPlayback, true, 10_000_000_000, 2500), 10);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getPlaybackLastHeardAt,
  getPlaybackLastHeardLabel
} from '../src/playbackActivity.js';

test('a just-paused local track does not inherit an older cached last-heard time', () => {
  const pausedAt = '2026-12-09T15:00:00.000Z';
  const pausedPlayback = {
    isPlaying: false,
    updatedAt: pausedAt
  };
  const staleProfilePlayback = {
    lastHeardAt: '2026-12-09T14:30:00.000Z'
  };

  assert.equal(getPlaybackLastHeardAt(pausedPlayback), pausedAt);
  assert.equal(
    getPlaybackLastHeardLabel(pausedPlayback, false, null, Date.parse(pausedAt) + 1000),
    'hace unos segundos'
  );
  assert.equal(
    getPlaybackLastHeardAt(pausedPlayback, staleProfilePlayback),
    staleProfilePlayback.lastHeardAt
  );
});

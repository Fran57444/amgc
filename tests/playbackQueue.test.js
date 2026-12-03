import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getQueueAdvanceCount,
  isCurrentAccountQueuePlayRequest,
  selectUpcomingQueueItem
} from '../src/playbackQueue.js';
import { shouldRetryPendingPlaybackTakeover } from '../src/playbackState.js';

test('selectUpcomingQueueItem stages the selected track without mutating its queue', () => {
  const queue = ['first', 'selected', 'later'];
  const selection = selectUpcomingQueueItem(queue, 1);

  assert.deepEqual(selection, {
    track: 'selected',
    remainingTracks: ['later']
  });
  assert.deepEqual(queue, ['first', 'selected', 'later']);
});

test('selectUpcomingQueueItem rejects invalid indexes', () => {
  assert.equal(selectUpcomingQueueItem(['track'], -1), null);
  assert.equal(selectUpcomingQueueItem(['track'], 1), null);
  assert.equal(selectUpcomingQueueItem([], 0), null);
});

test('account queue play requests require the current revision and membership', () => {
  const request = {
    requestedRevision: 12,
    currentRevision: 12,
    songId: 'song-b',
    songIds: ['song-a', 'song-b']
  };

  assert.equal(isCurrentAccountQueuePlayRequest(request), true);
  assert.equal(isCurrentAccountQueuePlayRequest({ ...request, requestedRevision: 11 }), false);
  assert.equal(isCurrentAccountQueuePlayRequest({ ...request, requestedRevision: '10' }), false);
  assert.equal(isCurrentAccountQueuePlayRequest({ ...request, songId: 'removed-song' }), false);
  assert.equal(isCurrentAccountQueuePlayRequest({ ...request, requestedRevision: undefined }), false);
});

test('getQueueAdvanceCount identifies only prefix consumption', () => {
  assert.equal(getQueueAdvanceCount(['a', 'b', 'c'], ['b', 'c']), 1);
  assert.equal(getQueueAdvanceCount(['a', 'b', 'c'], ['c']), 2);
  assert.equal(getQueueAdvanceCount(['a', 'b'], ['a', 'b']), 0);
  assert.equal(getQueueAdvanceCount(['a', 'b'], ['a', 'c']), null);
  assert.equal(getQueueAdvanceCount(['a'], ['a', 'b']), null);
});

test('pending playback takeovers do not replace another connected device owner', () => {
  const playback = { deviceId: 'phone', isPlaying: true };
  const devices = [{ deviceId: 'phone', isConnected: true }];

  assert.equal(shouldRetryPendingPlaybackTakeover({ playback, devices, deviceId: 'desktop' }), false);
  assert.equal(shouldRetryPendingPlaybackTakeover({
    playback: { ...playback, isPlaying: false },
    devices,
    deviceId: 'desktop'
  }), false);
});

test('pending playback takeovers can resume when no competing owner is active', () => {
  assert.equal(shouldRetryPendingPlaybackTakeover({ playback: null, deviceId: 'desktop' }), true);
  assert.equal(shouldRetryPendingPlaybackTakeover({
    playback: { deviceId: 'desktop', isPlaying: true },
    deviceId: 'desktop'
  }), true);
  assert.equal(shouldRetryPendingPlaybackTakeover({
    playback: { deviceId: 'phone', isPlaying: false },
    devices: [{ deviceId: 'phone', isConnected: false }],
    deviceId: 'desktop'
  }), true);
  assert.equal(shouldRetryPendingPlaybackTakeover({
    playback: { deviceId: 'desktop', transferPending: true },
    deviceId: 'desktop'
  }), false);
});

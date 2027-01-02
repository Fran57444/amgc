import assert from 'node:assert/strict';
import test from 'node:test';
import {
  shouldApplyRemotePlaybackUpdate,
  shouldPreferPersistedPlayback
} from '../src/playbackState.js';

test('uses newer persisted playback from another device', () => {
  const cached = {
    songId: 'pc-song',
    deviceId: 'pc',
    sourceUpdatedAt: 100
  };
  const persisted = {
    songId: 'phone-song',
    deviceId: 'phone',
    sourceUpdatedAt: 200
  };

  assert.equal(shouldPreferPersistedPlayback(cached, persisted), true);
});

test('prefers persisted playback by server revision before timestamps', () => {
  assert.equal(shouldPreferPersistedPlayback({
    songId: 'pc-song',
    deviceId: 'pc',
    playbackRevision: 10,
    sourceUpdatedAt: 999
  }, {
    songId: 'phone-song',
    deviceId: 'phone',
    playbackRevision: 11,
    sourceUpdatedAt: 1
  }), true);
});

test('uses persisted playback when it is a pending transfer to the cached device', () => {
  const cached = {
    songId: 'pc-song',
    deviceId: 'pc',
    sourceUpdatedAt: 100
  };
  const persisted = {
    songId: 'phone-song',
    deviceId: 'phone',
    transferPending: true,
    transferTargetDeviceId: 'pc',
    sourceUpdatedAt: 200
  };

  assert.equal(shouldPreferPersistedPlayback(cached, persisted), true);
});

test('uses a newer persisted update from the cached owner', () => {
  const cached = {
    songId: 'song',
    deviceId: 'pc',
    sourceUpdatedAt: 100
  };
  const persisted = {
    songId: 'song',
    deviceId: 'pc',
    sourceUpdatedAt: 200
  };

  assert.equal(shouldPreferPersistedPlayback(cached, persisted), true);
});

test('keeps a local playback action ahead of stale remote account activity', () => {
  assert.equal(shouldApplyRemotePlaybackUpdate({
    playback: { deviceId: 'phone', songId: 'phone-song' },
    localActionAt: 100,
    localPlaybackActive: true
  }), false);
});

test('allows an explicit transfer to replace local playback', () => {
  assert.equal(shouldApplyRemotePlaybackUpdate({
    playback: { deviceId: 'phone', songId: 'phone-song' },
    localActionAt: 100,
    localPlaybackActive: true,
    explicitTransfer: true
  }), true);
});

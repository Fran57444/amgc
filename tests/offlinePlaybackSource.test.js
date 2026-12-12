import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getDriveAudioErrorHandlingMode,
  getPlaybackAudioUrl,
} from '../src/offlineMedia.js';

test('playback uses a downloaded source before Drive while online', () => {
  assert.equal(getPlaybackAudioUrl({
    cachedUrl: 'blob:downloaded-audio',
    sourceUrl: 'https://drive.google.com/uc?id=file-id',
    online: true
  }), 'blob:downloaded-audio');
});

test('playback never selects a remote source while offline or offline-only', () => {
  assert.equal(getPlaybackAudioUrl({
    sourceUrl: 'https://drive.google.com/uc?id=file-id',
    online: false
  }), '');
  assert.equal(getPlaybackAudioUrl({
    sourceUrl: 'https://drive.google.com/uc?id=file-id',
    online: true,
    offlineOnly: true
  }), '');
});

test('online playback streams directly from its source when no downloaded copy exists', () => {
  const driveUrl = 'https://drive.google.com/uc?id=file-id';
  assert.equal(getPlaybackAudioUrl({
    sourceUrl: driveUrl,
    online: true
  }), driveUrl);
});

test('Drive recovery waits for the active load to handle its playback-start error', () => {
  const error = {
    androidNative: true,
    online: true,
    autoplay: true,
    isDriveAudio: true,
    errorCode: 4
  };

  assert.equal(getDriveAudioErrorHandlingMode({
    ...error,
    playbackStartPending: true
  }), 'defer');
  assert.equal(getDriveAudioErrorHandlingMode(error), 'recover');
  assert.equal(getDriveAudioErrorHandlingMode({
    ...error,
    offlineOnly: true
  }), 'report');
});

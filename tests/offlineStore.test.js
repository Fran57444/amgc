import test from 'node:test';
import assert from 'node:assert/strict';
import { isOfflineModeAudioRecord } from '../src/offlineStore.js';

test('only audio marked as downloaded by offline mode gets an offline badge', () => {
  assert.equal(isOfflineModeAudioRecord({
    key: 'song:song-1:audio',
    offlineMode: true,
    blob: new Blob(['audio'])
  }), true);
  assert.equal(isOfflineModeAudioRecord({
    key: 'song:song-1:audio',
    offlineMode: true,
    localPath: 'C:\\music\\song.mp3'
  }), false);
  assert.equal(isOfflineModeAudioRecord({
    key: 'song:song-1:audio',
    offlineMode: false
  }), false);
  assert.equal(isOfflineModeAudioRecord({
    key: 'song:song-1:audio'
  }), false);
  assert.equal(isOfflineModeAudioRecord({
    key: 'song:song-1:audio',
    offlineMode: true
  }), false);
  assert.equal(isOfflineModeAudioRecord({
    key: 'playlist:playlist-1:audio',
    offlineMode: true
  }), false);
});

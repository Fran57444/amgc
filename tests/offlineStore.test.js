import test from 'node:test';
import assert from 'node:assert/strict';
import { isOfflineAudioRecord } from '../src/offlineStore.js';

test('only explicitly offline-mode audio blobs and Android files are recognized as offline-ready', () => {
  assert.equal(isOfflineAudioRecord({
    key: 'song:song-1:audio',
    offlineMode: true,
    blob: new Blob(['audio'])
  }), true);
  assert.equal(isOfflineAudioRecord({
    key: 'song:song-1:audio',
    offlineMode: true,
    localPath: 'C:\\music\\song.mp3'
  }), true);
  assert.equal(isOfflineAudioRecord({
    key: 'song:song-1:audio',
    offlineMode: false,
    blob: new Blob(['audio'])
  }), false);
  assert.equal(isOfflineAudioRecord({
    key: 'song:song-1:audio',
    localPath: 'C:\\music\\song.mp3'
  }), false);
  assert.equal(isOfflineAudioRecord({
    key: 'song:song-1:audio',
    offlineMode: false
  }), false);
  assert.equal(isOfflineAudioRecord({
    key: 'song:song-1:audio'
  }), false);
  assert.equal(isOfflineAudioRecord({
    key: 'song:song-1:audio',
    offlineMode: true,
    localPath: '  '
  }), false);
  assert.equal(isOfflineAudioRecord({
    key: 'playlist:playlist-1:audio',
    offlineMode: true
  }), false);
});

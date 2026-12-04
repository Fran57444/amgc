import test from 'node:test';
import assert from 'node:assert/strict';
import { getMusicCatalogSignature } from '../src/catalogSignature.js';

test('local cached cover URLs do not make an unchanged catalog look different', () => {
  const catalogSong = { _id: 'song-1', name: 'Song', cover: '/cover.jpg' };
  const hydratedSong = { ...catalogSong, localCover: '/__offline/song/song-1/cover' };

  assert.equal(
    getMusicCatalogSignature([hydratedSong]),
    getMusicCatalogSignature([catalogSong])
  );
});

test('server catalog changes still produce a different signature', () => {
  assert.notEqual(
    getMusicCatalogSignature([{ _id: 'song-1', name: 'Old name' }]),
    getMusicCatalogSignature([{ _id: 'song-1', name: 'New name' }])
  );
});

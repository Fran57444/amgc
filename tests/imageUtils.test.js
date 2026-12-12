import test from 'node:test';
import assert from 'node:assert/strict';
import { isDefaultArtworkUrl } from '../src/imageUtils.js';

test('recognizes the default artwork by path for relative and absolute URLs', () => {
  assert.equal(isDefaultArtworkUrl('/img/vinculo.png'), true);
  assert.equal(isDefaultArtworkUrl('https://api.example.test/img/vinculo.png?cache=1#cover'), true);
  assert.equal(isDefaultArtworkUrl('https://cdn.example.test/IMG/VINCULO.PNG'), true);
});

test('does not classify real artwork or unrelated image paths as the default', () => {
  assert.equal(isDefaultArtworkUrl('/img/album-cover.jpg'), false);
  assert.equal(isDefaultArtworkUrl('/img/vinculo.png.backup'), false);
  assert.equal(isDefaultArtworkUrl(''), false);
  assert.equal(isDefaultArtworkUrl(null), false);
});

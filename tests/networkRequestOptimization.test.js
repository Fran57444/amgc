import assert from 'node:assert/strict';
import test from 'node:test';
import {
    getOfflineMediaSourceIdentity,
    groupOfflineResourcesBySource
} from '../src/offlineMedia.js';

test('Drive and Render proxy URLs for one file share an offline source identity', () => {
    const fileId = 'a'.repeat(25);

    assert.equal(
        getOfflineMediaSourceIdentity(`https://drive.google.com/file/d/${fileId}/view`),
        `drive:${fileId}`
    );
    assert.equal(
        getOfflineMediaSourceIdentity(`https://app.example/api/media/${fileId}`),
        `drive:${fileId}`
    );
});

test('offline media groups duplicate sources while retaining each resource key', () => {
    const fileId = 'a'.repeat(25);
    const otherFileId = 'b'.repeat(25);
    const resources = [
        ['song:one:cover', `https://drive.google.com/file/d/${fileId}/view`],
        ['song:two:cover', `https://app.example/api/media/${fileId}`],
        ['song:three:audio', `https://app.example/api/media/${otherFileId}`]
    ];

    const groups = groupOfflineResourcesBySource(resources, url => url);
    const matchingGroup = groups.get(`drive:${fileId}`);

    assert.equal(groups.size, 2);
    assert.deepEqual(
        matchingGroup.items.map(item => item.key),
        ['song:one:cover', 'song:two:cover']
    );
});


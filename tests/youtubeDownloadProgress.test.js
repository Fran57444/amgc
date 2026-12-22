import test from 'node:test';
import assert from 'node:assert/strict';
import { parseYtDlpDownloadProgress } from '../backend/youtubeDownloadProgress.js';

test('parses yt-dlp percentage and byte totals', () => {
    assert.deepEqual(
        parseYtDlpDownloadProgress('[download] AMGC_YTDLP_PROGRESS: 37.5%|393216|1048576|NA'),
        { percent: 37.5, downloadedBytes: 393216, totalBytes: 1048576 }
    );
    assert.deepEqual(
        parseYtDlpDownloadProgress('AMGC_YTDLP_PROGRESS: NA%|524288|NA|2097152'),
        { percent: 25, downloadedBytes: 524288, totalBytes: 2097152 }
    );
    assert.deepEqual(
        parseYtDlpDownloadProgress('AMGC_YTDLP_PROGRESS: NA%|131072|NA|NA'),
        { percent: null, downloadedBytes: 131072, totalBytes: null }
    );
    assert.deepEqual(
        parseYtDlpDownloadProgress('AMGC_YTDLP_PROGRESS: 100%'),
        { percent: 100, downloadedBytes: null, totalBytes: null }
    );
});

test('rejects unrelated or invalid yt-dlp progress output', () => {
    assert.equal(parseYtDlpDownloadProgress('[download] 37.5%'), null);
    assert.equal(parseYtDlpDownloadProgress('AMGC_YTDLP_PROGRESS: 101%'), null);
    assert.equal(parseYtDlpDownloadProgress('AMGC_YTDLP_PROGRESS: NA%|NA|NA|NA'), null);
});

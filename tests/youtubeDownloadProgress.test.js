import test from 'node:test';
import assert from 'node:assert/strict';
import { parseYtDlpDownloadProgress } from '../backend/youtubeDownloadProgress.js';

test('parses yt-dlp percentage updates without accepting unrelated or invalid output', () => {
    assert.equal(parseYtDlpDownloadProgress('[download] AMGC_YTDLP_PROGRESS: 37.5%'), 37.5);
    assert.equal(parseYtDlpDownloadProgress('AMGC_YTDLP_PROGRESS: 100%'), 100);
    assert.equal(parseYtDlpDownloadProgress('[download] 37.5%'), null);
    assert.equal(parseYtDlpDownloadProgress('AMGC_YTDLP_PROGRESS: 101%'), null);
});

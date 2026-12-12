export function parseYtDlpDownloadProgress(line) {
    const match = String(line || '').match(/AMGC_YTDLP_PROGRESS:\s*(\d+(?:\.\d+)?)%/);
    if (!match) return null;
    const percent = Number(match[1]);
    return Number.isFinite(percent) && percent >= 0 && percent <= 100
        ? percent
        : null;
}

export function parseYtDlpDownloadProgress(line) {
    const marker = 'AMGC_YTDLP_PROGRESS:';
    const progressLine = String(line || '');
    const markerIndex = progressLine.indexOf(marker);
    if (markerIndex < 0) return null;

    const value = progressLine.slice(markerIndex + marker.length).trim();
    const detailedMatch = value.match(/^([^|]+)\|([^|]+)\|([^|]+)\|([^\r\n]+)/);
    if (detailedMatch) {
        const parseBytes = input => {
            const bytes = Number(input.trim());
            return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
        };
        const downloadedBytes = parseBytes(detailedMatch[2]);
        const totalBytes = parseBytes(detailedMatch[3]) || parseBytes(detailedMatch[4]);
        const percentMatch = detailedMatch[1].match(/(\d+(?:\.\d+)?)%/);
        const reportedPercent = percentMatch ? Number(percentMatch[1]) : null;
        const percent = Number.isFinite(reportedPercent)
            ? reportedPercent
            : downloadedBytes !== null && totalBytes > 0
                ? (downloadedBytes / totalBytes) * 100
                : null;
        if (
            downloadedBytes === null
            || (percent !== null && (!Number.isFinite(percent) || percent < 0 || percent > 100))
        ) return null;

        return { percent, downloadedBytes, totalBytes };
    }

    const legacyPercentMatch = value.match(/^(\d+(?:\.\d+)?)%/);
    if (!legacyPercentMatch) return null;
    const percent = Number(legacyPercentMatch[1]);
    return Number.isFinite(percent) && percent >= 0 && percent <= 100
        ? { percent, downloadedBytes: null, totalBytes: null }
        : null;
}

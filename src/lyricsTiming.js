export function getActiveLyricIndex(lyrics, time) {
    if (!Array.isArray(lyrics) || lyrics.length === 0) return -1;
    if (lyrics.length > 1 && lyrics.every(line => line.time === 0)) return -1;

    let activeIndex = -1;
    for (let index = 0; index < lyrics.length; index += 1) {
        if (time < lyrics[index].time) break;
        activeIndex = index;
    }
    return activeIndex;
}

export function getLyricTransitionDuration(
    lyrics,
    activeIndex,
    time,
    maxDurationMs,
    reducedMotion = false
) {
    if (reducedMotion) return 1;
    const maxDuration = Math.max(0, Number(maxDurationMs) || 0);
    const nextLyricTime = lyrics[activeIndex + 1]?.time;
    if (!Number.isFinite(nextLyricTime) || !Number.isFinite(time)) return maxDuration;
    const remainingMs = Math.max(0, (nextLyricTime - time) * 1000);
    if (remainingMs <= 0) return 1;
    const availableTransitionMs = remainingMs * 0.35;
    return Math.max(1, Math.min(maxDuration, availableTransitionMs));
}

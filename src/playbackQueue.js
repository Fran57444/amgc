export function selectUpcomingQueueItem(queue, index) {
  if (!Array.isArray(queue) || !Number.isInteger(index) || index < 0 || index >= queue.length) {
    return null;
  }
  return {
    track: queue[index],
    remainingTracks: queue.slice(index + 1)
  };
}

export function isCurrentAccountQueuePlayRequest({
  requestedRevision,
  currentRevision,
  songId,
  songIds
} = {}) {
  const normalizedSongId = String(songId || '');
  return Number.isSafeInteger(requestedRevision)
    && Number.isSafeInteger(currentRevision)
    && requestedRevision === currentRevision
    && Boolean(normalizedSongId)
    && Array.isArray(songIds)
    && songIds.some(id => String(id) === normalizedSongId);
}

export function getQueueAdvanceCount(previousIds, nextIds) {
  if (!Array.isArray(previousIds) || !Array.isArray(nextIds) || nextIds.length > previousIds.length) {
    return null;
  }
  const advanceCount = previousIds.length - nextIds.length;
  return previousIds.slice(advanceCount).every((songId, index) => (
    String(songId) === String(nextIds[index])
  ))
    ? advanceCount
    : null;
}

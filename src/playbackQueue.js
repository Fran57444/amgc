export function selectUpcomingQueueItem(queue, index) {
  if (!Array.isArray(queue) || !Number.isInteger(index) || index < 0 || index >= queue.length) {
    return null;
  }
  return {
    track: queue[index],
    remainingTracks: queue.slice(index + 1)
  };
}

export function selectUpcomingQueueItemById(queue, songId, position = -1) {
  const normalizedSongId = String(songId || '');
  if (!Array.isArray(queue) || !normalizedSongId || !Number.isInteger(position) || position < 0) {
    return null;
  }
  const selectedPosition = String(queue[position]) === normalizedSongId
    ? position
    : queue.findIndex(item => String(item) === normalizedSongId);
  const selection = selectUpcomingQueueItem(queue, selectedPosition);
  return selection && String(selection.track) === normalizedSongId ? selection : null;
}

export function hasLocalAccountQueueChanges(localSongIds, snapshotSongIds, hasCachedSnapshot) {
  if (!Array.isArray(localSongIds) || !Array.isArray(snapshotSongIds)) return false;
  if (!hasCachedSnapshot) return localSongIds.length > 0;
  return localSongIds.length !== snapshotSongIds.length
    || localSongIds.some((songId, index) => String(songId) !== String(snapshotSongIds[index]));
}

export function getQueueIndicesWithWrap(queueIndices, currentIndex) {
  if (!Array.isArray(queueIndices)) return [];
  const currentPosition = queueIndices.indexOf(currentIndex);
  if (currentPosition < 0) return [...queueIndices];
  const upcomingIndices = queueIndices.slice(currentPosition + 1);
  return upcomingIndices.length
    ? upcomingIndices
    : queueIndices.filter(index => index !== currentIndex);
}

export function removeQueuedTrackIds(queueIds, consumedTrackIds) {
  if (!Array.isArray(queueIds) || !Array.isArray(consumedTrackIds)) return [];
  const consumedIds = new Set(consumedTrackIds.map(String));
  return queueIds.filter(trackId => !consumedIds.has(String(trackId)));
}

export function preserveShuffleTrackIds(previousTrackIds, availableTrackIds, currentTrackId) {
  if (!Array.isArray(previousTrackIds) || !Array.isArray(availableTrackIds)) return [];
  const currentId = String(currentTrackId || '');
  const availableIds = new Set(availableTrackIds.map(String));
  const preservedIds = new Set();
  return previousTrackIds.map(String).filter(trackId => {
    if (
      !trackId
      || trackId === currentId
      || !availableIds.has(trackId)
      || preservedIds.has(trackId)
    ) return false;
    preservedIds.add(trackId);
    return true;
  });
}

export function createPlaybackNavigationQueue(onError = () => {}) {
  let latestRequestId = 0;

  return {
    enqueue(operation) {
      const requestId = ++latestRequestId;
      const isCurrent = () => requestId === latestRequestId;
      let result;
      try {
        result = operation({ requestId, isCurrent });
      } catch (error) {
        result = Promise.reject(error);
      }
      return Promise.resolve(result).catch(error => {
        if (isCurrent()) onError(error);
        return false;
      });
    }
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

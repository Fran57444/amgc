export function getQueueScrollTop({ manualClick = false, previousScrollTop = 0 } = {}) {
  return manualClick ? 0 : Math.max(0, Number(previousScrollTop) || 0);
}

export function getPreviousQueueTrackIndex(queue, currentTrackId) {
  if (!Array.isArray(queue) || !currentTrackId) return -1;
  const normalizedCurrentTrackId = String(currentTrackId);
  const currentPosition = queue.findIndex(track => (
    String(track?._id || track?.id || '') === normalizedCurrentTrackId
  ));
  return currentPosition > 0 ? currentPosition - 1 : -1;
}

export function getShuffleCandidates(queue, currentTrackId) {
  if (!Array.isArray(queue)) return [];
  const normalizedCurrentTrackId = String(currentTrackId || '');
  return queue
    .map((track, index) => ({ track, index }))
    .filter(({ track }) => String(track?._id || track?.id || '') !== normalizedCurrentTrackId)
    .map(({ index }) => index);
}

export function getSkippedQueueIndices(queueIndices, selectedTrackIndex) {
  if (!Array.isArray(queueIndices) || !Number.isInteger(selectedTrackIndex)) return [];
  const selectedPosition = queueIndices.indexOf(selectedTrackIndex);
  return selectedPosition > 0 ? queueIndices.slice(0, selectedPosition) : [];
}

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

export function resolveAccountQueueSnapshot({
  currentTrack,
  tracks = [],
  songIds = [],
  sourceSongIds = []
} = {}) {
  if (
    !currentTrack
    || !Array.isArray(tracks)
    || !Array.isArray(songIds)
    || !Array.isArray(sourceSongIds)
  ) return null;
  const tracksById = new Map(tracks.map(track => [
    String(track?._id || track?.id || ''),
    track
  ]));
  const upcomingTracks = songIds.map(songId => tracksById.get(String(songId)));
  const sourceTracks = sourceSongIds.map(songId => tracksById.get(String(songId)));
  if (upcomingTracks.some(track => !track) || sourceTracks.some(track => !track)) return null;
  return {
    upcomingTracks,
    sourceQueue: [currentTrack, ...sourceTracks]
  };
}

export function normalizeSharedQueueJoinSnapshot(snapshot = {}, fallbackRevision = 0) {
  const revision = Number.isSafeInteger(snapshot?.revision)
    && snapshot.revision >= 0
    ? snapshot.revision
    : (Number.isSafeInteger(fallbackRevision) && fallbackRevision >= 0 ? fallbackRevision : 0);

  return {
    revision,
    jamActive: snapshot?.jamActive === true,
    songIds: Array.isArray(snapshot?.songIds)
      ? snapshot.songIds.map(songId => String(songId || '')).filter(Boolean)
      : [],
    upcomingSongIds: Array.isArray(snapshot?.upcomingSongIds)
      ? snapshot.upcomingSongIds.map(songId => String(songId || '')).filter(Boolean)
      : [],
    queueName: typeof snapshot?.queueName === 'string' && snapshot.queueName.trim()
      ? snapshot.queueName.trim()
      : 'GENERAL'
  };
}

export function getAccountQueueSnapshotFingerprint({
  songIds = [],
  sourceSongIds = [],
  queueName = 'GENERAL'
} = {}) {
  const serialized = JSON.stringify([
    String(queueName || 'GENERAL'),
    sourceSongIds.map(String),
    songIds.map(String)
  ]);
  let high = 0xcbf29ce4;
  let low = 0x84222325;
  for (let index = 0; index < serialized.length; index += 1) {
    low = (low ^ serialized.charCodeAt(index)) >>> 0;
    const carry = Math.floor((low * 435) / 0x100000000);
    high = (Math.imul(high, 435) + Math.imul(low, 256) + carry) >>> 0;
    low = Math.imul(low, 435) >>> 0;
  }
  return `${high.toString(16).padStart(8, '0')}${low.toString(16).padStart(8, '0')}`;
}

export function shouldApplyAccountQueueSnapshot({
  revision,
  currentRevision,
  songIds,
  currentSongIds,
  sourceSongIds,
  currentSourceSongIds,
  queueName,
  currentQueueName,
  hasCachedSnapshot
} = {}) {
  if (
    !Number.isSafeInteger(revision)
    || revision < 0
    || !Number.isSafeInteger(currentRevision)
    || currentRevision < 0
    || !Array.isArray(songIds)
    || !Array.isArray(currentSongIds)
  ) return false;
  if (revision < currentRevision) return false;
  if (!hasCachedSnapshot || revision > currentRevision) return true;

  const incomingSourceIds = Array.isArray(sourceSongIds)
    ? sourceSongIds
    : currentSourceSongIds;
  const existingSourceIds = Array.isArray(currentSourceSongIds)
    ? currentSourceSongIds
    : [];
  const incomingQueueName = typeof queueName === 'string' && queueName.trim()
    ? queueName.trim()
    : currentQueueName || 'GENERAL';
  const existingQueueName = currentQueueName || 'GENERAL';
  const sameIds = (first, second) => Array.isArray(first)
    && Array.isArray(second)
    && first.length === second.length
    && first.every((id, index) => String(id) === String(second[index]));

  return sameIds(songIds, currentSongIds)
    && sameIds(incomingSourceIds, existingSourceIds)
    && incomingQueueName === existingQueueName;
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

export function getSequentialQueueIndices(queueLength, currentIndex) {
  if (!Number.isSafeInteger(queueLength) || queueLength < 0
    || !Number.isSafeInteger(currentIndex) || currentIndex < -1) return [];
  if (currentIndex < 0 || currentIndex >= queueLength) return [];
  return Array.from(
    { length: Math.max(0, queueLength - currentIndex - 1) },
    (_, offset) => currentIndex + offset + 1
  );
}

export function getSequentialPlaybackQueueIndices({
  queueName,
  activePlaylistId,
  catalogTracks,
  activeQueueTracks,
  anchorTrackId
} = {}) {
  if (!Array.isArray(catalogTracks) || !anchorTrackId) return [];
  const sourceQueue = queueName === 'GENERAL' && !activePlaylistId
    ? catalogTracks
    : activeQueueTracks;
  if (!Array.isArray(sourceQueue)) return [];
  const anchorPosition = sourceQueue.findIndex(track => (
    String(track?._id || track?.id || '') === String(anchorTrackId)
  ));
  if (anchorPosition < 0) return [];
  const catalogIndexByTrackId = new Map(catalogTracks.map((track, index) => [
    String(track?._id || track?.id || ''),
    index
  ]));
  return sourceQueue.slice(anchorPosition + 1)
    .map(track => catalogIndexByTrackId.get(String(track?._id || track?.id || '')))
    .filter(Number.isInteger);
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
  let latestRequestController = null;

  return {
    enqueue(operation) {
      latestRequestController?.abort();
      const requestId = ++latestRequestId;
      const requestController = new AbortController();
      latestRequestController = requestController;
      const isCurrent = () => requestId === latestRequestId;
      let result;
      try {
        result = operation({
          requestId,
          isCurrent,
          signal: requestController.signal
        });
      } catch (error) {
        result = Promise.reject(error);
      }
      return Promise.resolve(result).catch(error => {
        if (isCurrent()) onError(error);
        return false;
      }).finally(() => {
        if (latestRequestController === requestController) latestRequestController = null;
      });
    }
  };
}

export function isCurrentPlaybackNavigationSnapshot(snapshot, pendingSnapshot, loadSequence) {
  return Boolean(
    snapshot
    && snapshot === pendingSnapshot
    && snapshot.loadSequence === loadSequence
  );
}

export function shouldRestoreSavedPlayback({
  currentTrackId = '',
  currentLoadSequence,
  expectedLoadSequence
} = {}) {
  return Boolean(
    !String(currentTrackId || '')
    && Number.isSafeInteger(currentLoadSequence)
    && currentLoadSequence === expectedLoadSequence
  );
}

export function isCurrentAccountQueuePlayRequest({
  requestedRevision,
  currentRevision,
  songId,
  songIds,
  sourceSongIds = []
} = {}) {
  const normalizedSongId = String(songId || '');
  return Number.isSafeInteger(requestedRevision)
    && requestedRevision >= 0
    && Number.isSafeInteger(currentRevision)
    && currentRevision >= 0
    && requestedRevision <= currentRevision
    && Boolean(normalizedSongId)
    && (
      (Array.isArray(songIds) && songIds.some(id => String(id) === normalizedSongId))
      || (Array.isArray(sourceSongIds) && sourceSongIds.some(id => String(id) === normalizedSongId))
    );
}

export function appendAccountQueueSong(queue, songId) {
  return appendAccountQueueSongs(queue, [songId]);
}

export function appendAccountQueueSongs(queue, songIds) {
  const normalizedSongIds = Array.isArray(songIds)
    ? songIds.map(songId => String(songId || ''))
    : [];
  if (
    !queue
    || !Number.isSafeInteger(queue.revision)
    || queue.revision < 0
    || queue.revision >= Number.MAX_SAFE_INTEGER
    || !Array.isArray(queue.songIds)
    || !normalizedSongIds.length
    || normalizedSongIds.some(songId => !songId)
    || queue.songIds.length + normalizedSongIds.length > 5000
  ) return null;
  return {
    ...queue,
    revision: queue.revision + 1,
    songIds: [...queue.songIds, ...normalizedSongIds]
  };
}

export function isAccountQueueAddBatchConfirmed(snapshot, batch) {
  return Boolean(
    batch?.sent === true
    && Number.isSafeInteger(snapshot?.revision)
    && Number.isSafeInteger(batch.baseRevision)
    && snapshot.revision > batch.baseRevision
    && Array.isArray(snapshot.songIds)
    && Array.isArray(batch.songIds)
    && batch.songIds.length > 0
    && snapshot.songIds.length >= batch.songIds.length
    && batch.songIds.every((songId, index) => (
      String(snapshot.songIds[snapshot.songIds.length - batch.songIds.length + index])
      === String(songId)
    ))
  );
}

export function isQueueTrackPlayable({ hasSource, hasOfflineAudio, offlineOnly, online } = {}) {
  if (online !== true || offlineOnly === true) return hasOfflineAudio === true;
  return hasSource === true || hasOfflineAudio === true;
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

export function remapPlaybackHistory(history, trackIds) {
  if (!Array.isArray(history) || !Array.isArray(trackIds)) return [];
  const indexByTrackId = new Map(trackIds.map((trackId, index) => [String(trackId || ''), index]));
  return history
    .map(entry => {
      const trackId = String(entry?.trackId || '');
      const index = indexByTrackId.get(trackId);
      return trackId && Number.isInteger(index)
        ? { index, trackId, source: entry.source }
        : null;
    })
    .filter(Boolean);
}

export function appendPlaybackHistoryEntry(history, entry, maxEntries = 100) {
  if (!entry?.track) return Array.isArray(history) ? [...history] : [];
  const limit = Number.isSafeInteger(maxEntries) && maxEntries > 0 ? maxEntries : 100;
  return [...(Array.isArray(history) ? history : []), entry].slice(-limit);
}

export function applyAccountQueueAdvance({
  revision,
  currentRevision,
  count = 0,
  sourceCount = 0,
  songIds,
  sourceSongIds
} = {}) {
  if (
    !Number.isSafeInteger(revision)
    || !Number.isSafeInteger(currentRevision)
    || revision !== currentRevision + 1
    || !Number.isSafeInteger(count)
    || count < 0
    || !Number.isSafeInteger(sourceCount)
    || sourceCount < 0
    || count + sourceCount < 1
    || !Array.isArray(songIds)
    || count > songIds.length
    || !Array.isArray(sourceSongIds)
    || sourceCount > sourceSongIds.length
  ) return null;

  return {
    revision,
    songIds: songIds.slice(count),
    sourceSongIds: sourceSongIds.slice(sourceCount)
  };
}

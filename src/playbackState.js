export const PLAYBACK_TRANSFER_TIMEOUT_MS = 120000;
export const PLAYBACK_TRANSFER_CLIENT_TIMEOUT_MS = 140000;
export const PLAYBACK_TRANSFER_AUDIO_TIMEOUT_MS = 60000;
export const PLAYBACK_CONTROL_TRACK_TIMEOUT_MS = 15000;
export const PLAYBACK_TRANSFER_LOCK_MAX_AGE_MS = PLAYBACK_TRANSFER_TIMEOUT_MS + 30000;

export function shouldRestartCurrentOnPrevious({
    currentTime = 0,
    threshold = 10,
    hasPrevious = false
} = {}) {
    return !hasPrevious || (Number(currentTime) || 0) >= threshold;
}

export function resolvePlaybackTransferQueue(songIds, tracks) {
  if (
    !Array.isArray(songIds)
    || songIds.length === 0
    || songIds.length > 5000
    || !Array.isArray(tracks)
  ) return null;
  const tracksById = new Map(tracks.map(track => [
    String(track?._id || track?.id || ''),
    track
  ]).filter(([trackId]) => trackId));
  const queue = songIds.map(songId => tracksById.get(String(songId || '')));
  return queue.every(Boolean) ? queue : null;
}

export function isPlaybackTransferLockExpired(startedAt, now = Date.now()) {
  return !Number.isFinite(startedAt)
    || !Number.isFinite(now)
    || now - startedAt >= PLAYBACK_TRANSFER_LOCK_MAX_AGE_MS;
}

export function normalizePendingPlaybackTakeover(value) {
  const pending = typeof value === 'string' ? { songId: value } : value;
  const songId = String(pending?.songId || '').trim();
  if (!songId) return null;
  return {
    requestId: typeof pending.requestId === 'string' ? pending.requestId.trim() : '',
    songId,
    resumeAfterTransfer: pending.resumeAfterTransfer !== false,
    createdAt: Number.isSafeInteger(pending.createdAt) ? pending.createdAt : 0
  };
}

export function shouldRetryPendingPlaybackTakeover({ intent } = {}) {
  return Boolean(intent?.songId);
}

export function isPendingPlaybackTakeoverConfirmed(intent, playback, deviceId) {
  return Boolean(
    intent?.requestId
    && playback?.transferRequestId === intent.requestId
    && playback?.deviceId === deviceId
    && String(playback?.songId || '') === intent.songId
    && playback?.transferPending !== true
    && playback?.isPlaying === intent.resumeAfterTransfer
  );
}

export function shouldPreferPersistedPlayback(cachedPlayback, persistedPlayback) {
  if (!persistedPlayback?.songId) return false;
  if (!cachedPlayback?.songId) return true;

  const persistedRevision = Number(persistedPlayback.playbackRevision) || 0;
  const cachedRevision = Number(cachedPlayback.playbackRevision) || 0;
  if (persistedRevision !== cachedRevision) {
    return persistedRevision > cachedRevision;
  }

  if (
    persistedPlayback.transferPending === true
    && (
      cachedPlayback.transferPending !== true
      || persistedPlayback.transferId !== cachedPlayback.transferId
    )
  ) {
    return true;
  }
  if (
    cachedPlayback.transferPending === true
    && persistedPlayback.transferPending !== true
    && persistedPlayback.transferId === cachedPlayback.transferId
  ) {
    return true;
  }
  if (
    persistedPlayback.transferId
    && persistedPlayback.transferId !== cachedPlayback.transferId
  ) {
    return true;
  }
  const persistedUpdatedAt = Number(persistedPlayback.sourceUpdatedAt)
    || Date.parse(persistedPlayback.updatedAt || '') || 0;
  const cachedUpdatedAt = Number(cachedPlayback.sourceUpdatedAt)
    || Date.parse(cachedPlayback.updatedAt || '') || 0;
  return persistedUpdatedAt >= cachedUpdatedAt;
}

export function isPlaybackTransferConfirmed(
  playback,
  { transferId, targetDeviceId, shouldResumeAfterTransfer } = {}
) {
  return Boolean(
    typeof transferId === 'string'
    && transferId
    && typeof targetDeviceId === 'string'
    && targetDeviceId
    && typeof shouldResumeAfterTransfer === 'boolean'
    && playback?.transferId === transferId
    && playback.deviceId === targetDeviceId
    && playback.transferPending !== true
    && playback.isPlaying === shouldResumeAfterTransfer
  );
}

export function getPlaybackTransferResumeState({
  authoritative,
  requestedResumeAfterTransfer,
  sourceIsPlaying
} = {}) {
  if (authoritative === true && typeof requestedResumeAfterTransfer === 'boolean') {
    return requestedResumeAfterTransfer;
  }
  return sourceIsPlaying === true;
}

export function isStaleDeferredPlaybackOwnerUpdate(update, transferId, deviceId) {
  const playback = update?.playback;
  return Boolean(
    transferId
    && playback?.transferId === transferId
    && playback.deviceId !== deviceId
  );
}

export function isNewPlaybackTransfer(transferId, activeTransferId) {
  return Boolean(transferId) && transferId !== activeTransferId;
}

export function shouldApplyRemotePlaybackUpdate({
  playback,
  localActionAt = 0,
  localPlaybackActive = false,
  explicitTransfer = false,
  pendingTakeover = false
} = {}) {
  if (!playback?.deviceId) return true;
  if (explicitTransfer || pendingTakeover) return true;
  if (!localPlaybackActive || !localActionAt) return true;
  return false;
}

export function normalizePlaybackDeviceList(devices = []) {
  const sortedDevices = [...devices].sort((first, second) => (
    Number(second.isConnected === true) - Number(first.isConnected === true)
    || (Date.parse(second.lastSeenAt || '') || 0) - (Date.parse(first.lastSeenAt || '') || 0)
    || String(first.deviceId || '').localeCompare(String(second.deviceId || ''))
  ));
  const getName = device => {
    const name = typeof device.deviceName === 'string'
      ? device.deviceName.normalize('NFKC').replace(/\s+/g, ' ').trim()
      : '';
    return name || `Dispositivo · ${String(device.deviceId || '').slice(-6).toUpperCase()}`;
  };
  const getNameKey = device => (
    `${device.deviceType || 'unknown'}:${getName(device).toLocaleLowerCase()}`
  );
  const connectedNameCounts = new Map();
  for (const device of sortedDevices) {
    if (device.isConnected !== true) continue;
    const key = getNameKey(device);
    connectedNameCounts.set(key, (connectedNameCounts.get(key) || 0) + 1);
  }

  const disconnectedGroups = new Map();
  const visibleDevices = [];
  for (const device of sortedDevices) {
    const key = getNameKey(device);
    const connected = device.isConnected === true;
    if (connected) {
      const deviceName = getName(device);
      visibleDevices.push({
        ...device,
        deviceName: connectedNameCounts.get(key) > 1
          ? `${deviceName} · ${String(device.deviceId || '').slice(-6).toUpperCase()}`
          : deviceName
      });
      continue;
    }

    if (connectedNameCounts.has(key)) continue;
    let group = disconnectedGroups.get(key);
    if (!group) {
      group = {
        ...device,
        deviceName: getName(device),
        duplicateDeviceIds: []
      };
      disconnectedGroups.set(key, group);
      visibleDevices.push(group);
    }
    group.duplicateDeviceIds.push(String(device.deviceId));
  }

  return visibleDevices.map(device => {
    if (!Array.isArray(device.duplicateDeviceIds)) return device;
    const duplicateCount = device.duplicateDeviceIds.length;
    return {
      ...device,
      deviceName: duplicateCount > 1
        ? `${device.deviceName} · ${duplicateCount} registros`
        : device.deviceName,
      duplicateCount
    };
  });
}

export function createPlaybackTransferSingleFlight() {
  const inFlightTransfers = new Map();
  const completedTransfers = new Map();
  const completedTransferTtlMs = 60000;
  const completedTransferLimit = 32;

  return (transferId, operation) => {
    const key = String(transferId || '');
    if (!key) return Promise.resolve().then(operation);

    const now = Date.now();
    for (const [completedId, completed] of completedTransfers) {
      if (now - completed.completedAt >= completedTransferTtlMs) {
        completedTransfers.delete(completedId);
      }
    }
    const completed = completedTransfers.get(key);
    if (completed) return Promise.resolve(completed.result);

    const existing = inFlightTransfers.get(key);
    if (existing) return existing;

    const promise = Promise.resolve().then(operation).then(result => {
      if (result?.success === true) {
        completedTransfers.set(key, { result, completedAt: Date.now() });
        while (completedTransfers.size > completedTransferLimit) {
          completedTransfers.delete(completedTransfers.keys().next().value);
        }
      }
      return result;
    });
    inFlightTransfers.set(key, promise);
    return promise.finally(() => {
      if (inFlightTransfers.get(key) === promise) inFlightTransfers.delete(key);
    });
  };
}

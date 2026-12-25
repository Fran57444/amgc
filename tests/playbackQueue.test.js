import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendAccountQueueSongs,
  appendAccountQueueSong,
  appendPlaybackHistoryEntry,
  applyAccountQueueAdvance,
  createPlaybackNavigationQueue,
  getPreviousQueueTrackIndex,
  getQueueAdvanceCount,
  getShuffleCandidates,
  getSequentialQueueIndices,
  getQueueIndicesWithWrap,
  getQueueScrollTop,
  getSkippedQueueIndices,
  getSequentialPlaybackQueueIndices,
  getAccountQueueSnapshotFingerprint,
  hasLocalAccountQueueChanges,
  isAccountQueueAddBatchConfirmed,
  isCurrentPlaybackNavigationSnapshot,
  isQueueTrackPlayable,
  isCurrentAccountQueuePlayRequest,
  normalizeSharedQueueJoinSnapshot,
  preserveShuffleTrackIds,
  remapPlaybackHistory,
  removeQueuedTrackIds,
  resolveAccountQueueSnapshot,
  selectUpcomingQueueItem,
  selectUpcomingQueueItemById,
  shouldApplyAccountQueueSnapshot,
  shouldRestoreSavedPlayback
} from '../src/playbackQueue.js';
import {
  createPlaybackTransferSingleFlight,
  getPlaybackTransferResumeState,
  isPlaybackTransferConfirmed,
  isPlaybackTransferLockExpired,
  isPendingPlaybackTakeoverConfirmed,
  isNewPlaybackTransfer,
  isStaleDeferredPlaybackOwnerUpdate,
  normalizePendingPlaybackTakeover,
  resolvePlaybackTransferQueue,
  shouldRestartCurrentOnPrevious,
  normalizePlaybackDeviceList,
  shouldRetryPendingPlaybackTakeover
} from '../src/playbackState.js';

test('selectUpcomingQueueItem stages the selected track without mutating its queue', () => {
  const queue = ['first', 'selected', 'later'];
  const selection = selectUpcomingQueueItem(queue, 1);

  assert.deepEqual(selection, {
    track: 'selected',
    remainingTracks: ['later']
  });
  assert.deepEqual(queue, ['first', 'selected', 'later']);
});

test('playback navigation rollback is rejected after another track load supersedes it', () => {
  const snapshot = { loadSequence: 4 };

  assert.equal(isCurrentPlaybackNavigationSnapshot(snapshot, snapshot, 4), true);
  assert.equal(isCurrentPlaybackNavigationSnapshot(snapshot, snapshot, 5), false);
  assert.equal(isCurrentPlaybackNavigationSnapshot(snapshot, { loadSequence: 4 }, 4), false);
});

test('saved playback restoration cannot overwrite a track selected during startup', () => {
  assert.equal(shouldRestoreSavedPlayback({
    currentLoadSequence: 4,
    expectedLoadSequence: 4
  }), true);
  assert.equal(shouldRestoreSavedPlayback({
    currentTrackId: 'selected-track',
    currentLoadSequence: 4,
    expectedLoadSequence: 4
  }), false);
  assert.equal(shouldRestoreSavedPlayback({
    currentLoadSequence: 5,
    expectedLoadSequence: 4
  }), false);
});

test('selectUpcomingQueueItem rejects invalid indexes', () => {
  assert.equal(selectUpcomingQueueItem(['track'], -1), null);
  assert.equal(selectUpcomingQueueItem(['track'], 1), null);
  assert.equal(selectUpcomingQueueItem([], 0), null);
});

test('shuffle candidates include the full source queue except the current track', () => {
  const queue = [
    { _id: 'first' },
    { _id: 'current' },
    { _id: 'third' },
    { _id: 'fourth' }
  ];
  assert.deepEqual(getShuffleCandidates(queue, 'current'), [0, 2, 3]);
  assert.deepEqual(getShuffleCandidates(queue, 'missing'), [0, 1, 2, 3]);
  assert.deepEqual(getShuffleCandidates(null, 'current'), []);
});

test('sequential GENERAL queue rendering does not restart at the catalog beginning', () => {
  assert.deepEqual(getSequentialQueueIndices(10, 6), [7, 8, 9]);
  assert.deepEqual(getSequentialQueueIndices(10, 9), []);
  assert.deepEqual(getSequentialQueueIndices(10, -1), []);
});

test('turning shuffle off restores GENERAL order from the current catalog track', () => {
  const catalogTracks = ['a', 'b', 'c', 'd'].map(id => ({ _id: id }));
  const staleShuffledQueue = [catalogTracks[3], catalogTracks[0], catalogTracks[2], catalogTracks[1]];

  assert.deepEqual(getSequentialPlaybackQueueIndices({
    queueName: 'GENERAL',
    catalogTracks,
    activeQueueTracks: staleShuffledQueue,
    anchorTrackId: 'b'
  }), [2, 3]);
  assert.deepEqual(getSequentialPlaybackQueueIndices({
    queueName: 'GENERAL',
    catalogTracks,
    activeQueueTracks: staleShuffledQueue,
    anchorTrackId: 'd'
  }), []);
  assert.deepEqual(getSequentialPlaybackQueueIndices({
    queueName: 'Road playlist',
    activePlaylistId: 'playlist-id',
    catalogTracks,
    activeQueueTracks: [catalogTracks[2], catalogTracks[0], catalogTracks[1]],
    anchorTrackId: 'c'
  }), [0, 1]);
});

test('account queue snapshots resolve the same current, source, and upcoming tracks atomically', () => {
  const currentTrack = { _id: 'current' };
  const tracks = [{ _id: 'source' }, { _id: 'upcoming' }];

  assert.deepEqual(resolveAccountQueueSnapshot({
    currentTrack,
    tracks,
    songIds: ['upcoming'],
    sourceSongIds: ['source']
  }), {
    upcomingTracks: [tracks[1]],
    sourceQueue: [currentTrack, tracks[0]]
  });
  assert.equal(resolveAccountQueueSnapshot({
    currentTrack,
    tracks,
    songIds: ['missing'],
    sourceSongIds: ['source']
  }), null);
});

test('shared queue join snapshots are normalized before the host snapshot arrives', () => {
  assert.deepEqual(normalizeSharedQueueJoinSnapshot({
    revision: 3,
    jamActive: true,
    songIds: ['source-a', null],
    upcomingSongIds: ['upcoming-a'],
    queueName: ' Rock '
  }), {
    revision: 3,
    jamActive: true,
    songIds: ['source-a'],
    upcomingSongIds: ['upcoming-a'],
    queueName: 'Rock'
  });
  assert.deepEqual(normalizeSharedQueueJoinSnapshot({
    revision: -1,
    songIds: 'invalid',
    upcomingSongIds: null
  }, 2), {
    revision: 2,
    jamActive: false,
    songIds: [],
    upcomingSongIds: [],
    queueName: 'GENERAL'
  });
});

test('manual queue clicks reset scroll while other updates preserve it', () => {
  assert.equal(getQueueScrollTop({ manualClick: true, previousScrollTop: 640 }), 0);
  assert.equal(getQueueScrollTop({ manualClick: false, previousScrollTop: 640 }), 640);
  assert.equal(getQueueScrollTop({ manualClick: false, previousScrollTop: -20 }), 0);
});

test('previous playback restarts after ten seconds or without an available previous track', () => {
  assert.equal(shouldRestartCurrentOnPrevious({ currentTime: 9.99, hasPrevious: true }), false);
  assert.equal(shouldRestartCurrentOnPrevious({ currentTime: 10, hasPrevious: true }), true);
  assert.equal(shouldRestartCurrentOnPrevious({ currentTime: 2, hasPrevious: false }), true);
});

test('previous track follows the complete current queue order when jumping ahead', () => {
  const queue = Array.from({ length: 10 }, (_, index) => ({ _id: `song-${index + 1}` }));
  assert.equal(getPreviousQueueTrackIndex(queue, 'song-10'), 8);
  assert.equal(getPreviousQueueTrackIndex(queue, 'song-1'), -1);
});

test('queue source selection retains skipped tracks in playback order', () => {
  assert.deepEqual(getSkippedQueueIndices([1, 2, 3], 3), [1, 2]);
  assert.deepEqual(getSkippedQueueIndices([1, 2, 3], 1), []);
  assert.deepEqual(getSkippedQueueIndices([1, 2, 3], 4), []);
  assert.deepEqual(getSkippedQueueIndices(null, 3), []);
});

test('queue playback accepts an older revision only while the selected song remains queued', () => {
  assert.equal(isCurrentAccountQueuePlayRequest({
    requestedRevision: 4,
    currentRevision: 5,
    songId: 'selected',
    songIds: ['selected', 'later']
  }), true);
  assert.equal(isCurrentAccountQueuePlayRequest({
    requestedRevision: 6,
    currentRevision: 5,
    songId: 'selected',
    songIds: ['selected', 'later']
  }), false);
  assert.equal(isCurrentAccountQueuePlayRequest({
    requestedRevision: 4,
    currentRevision: 5,
    songId: 'removed',
    songIds: ['selected', 'later']
  }), false);
  assert.equal(isCurrentAccountQueuePlayRequest({
    requestedRevision: 4,
    currentRevision: 5,
    songId: 'source-track',
    songIds: ['selected', 'later'],
    sourceSongIds: ['source-track']
  }), true);
  assert.equal(isCurrentAccountQueuePlayRequest({
    requestedRevision: -1,
    currentRevision: 5,
    songId: 'selected',
    songIds: ['selected']
  }), false);
});

test('remote queue additions append one song without mutating the existing snapshot', () => {
  const queue = {
    revision: 3,
    songIds: ['first'],
    sourceSongIds: ['source'],
    queueName: 'GENERAL'
  };

  assert.deepEqual(appendAccountQueueSong(queue, 'second'), {
    revision: 4,
    songIds: ['first', 'second'],
    sourceSongIds: ['source'],
    queueName: 'GENERAL'
  });
  assert.deepEqual(queue.songIds, ['first']);
  assert.equal(appendAccountQueueSong({ ...queue, songIds: Array(5000).fill('song') }, 'next'), null);
});

test('remote queue batches append together and enforce the total limit', () => {
  const queue = {
    revision: 3,
    songIds: ['first'],
    sourceSongIds: ['source'],
    queueName: 'GENERAL'
  };

  assert.deepEqual(appendAccountQueueSongs(queue, ['second', 'third']), {
    revision: 4,
    songIds: ['first', 'second', 'third'],
    sourceSongIds: ['source'],
    queueName: 'GENERAL'
  });
  assert.equal(appendAccountQueueSongs(queue, []), null);
  assert.equal(appendAccountQueueSongs({
    ...queue,
    songIds: Array(4999).fill('song')
  }, ['one', 'two']), null);
});

test('remote queue add retries are confirmed only by a newer snapshot containing the exact appended batch', () => {
  const batch = {
    sent: true,
    baseRevision: 4,
    songIds: ['new-a', 'new-b']
  };

  assert.equal(isAccountQueueAddBatchConfirmed({
    revision: 5,
    songIds: ['old', 'new-a', 'new-b']
  }, batch), true);
  assert.equal(isAccountQueueAddBatchConfirmed({
    revision: 4,
    songIds: ['old', 'new-a', 'new-b']
  }, batch), false);
  assert.equal(isAccountQueueAddBatchConfirmed({
    revision: 5,
    songIds: ['old', 'new-b', 'new-a']
  }, batch), false);
  assert.equal(isAccountQueueAddBatchConfirmed({
    revision: 5,
    songIds: ['old', 'new-a', 'new-b']
  }, { ...batch, sent: false }), false);
});

test('queue track availability requires cached audio while offline', () => {
  assert.equal(isQueueTrackPlayable({
    hasSource: true,
    hasOfflineAudio: false,
    offlineOnly: false,
    online: true
  }), true);
  assert.equal(isQueueTrackPlayable({
    hasSource: false,
    hasOfflineAudio: true,
    offlineOnly: false,
    online: true
  }), true);
  assert.equal(isQueueTrackPlayable({
    hasSource: true,
    hasOfflineAudio: false,
    offlineOnly: true,
    online: true
  }), false);
  assert.equal(isQueueTrackPlayable({
    hasSource: true,
    hasOfflineAudio: false,
    offlineOnly: false,
    online: false
  }), false);
  assert.equal(isQueueTrackPlayable({
    hasSource: false,
    hasOfflineAudio: true,
    offlineOnly: false,
    online: false
  }), true);
});

test('takeover consumes only the selected account-queue item and earlier items', () => {
  const queue = ['first', 'selected', 'later'];
  const selection = selectUpcomingQueueItemById(queue, 'selected', 1);

  assert.deepEqual(selection, {
    track: 'selected',
    remainingTracks: ['later']
  });
  assert.deepEqual(queue, ['first', 'selected', 'later']);
  assert.equal(selectUpcomingQueueItemById(queue, 'selected', -1), null);
});

test('rapid forward navigation keeps every intermediate track in playback history', () => {
  const first = { track: { id: '1' }, queue: [], queueIndex: 0 };
  const second = { track: { id: '2' }, queue: [], queueIndex: 1 };
  const history = appendPlaybackHistoryEntry(
    appendPlaybackHistoryEntry([], first),
    second
  );

  assert.deepEqual(history.map(entry => entry.track.id), ['1', '2']);
});

test('transferred playback preserves the sender queue order', () => {
  const tracks = [{ id: '1' }, { id: '2' }, { id: '3' }];

  assert.deepEqual(
    resolvePlaybackTransferQueue(['3', '1', '2'], tracks),
    [tracks[2], tracks[0], tracks[1]]
  );
  assert.equal(resolvePlaybackTransferQueue(['3', 'missing'], tracks), null);
});

test('playback navigation starts the newest request immediately and invalidates older work', async () => {
  const navigationQueue = createPlaybackNavigationQueue();
  const order = [];
  let firstSignal;
  const first = navigationQueue.enqueue(({ isCurrent, signal }) => new Promise(resolve => {
    firstSignal = signal;
    order.push('first-start');
    signal.addEventListener('abort', () => {
      order.push('first-cancelled');
      resolve(false);
    }, { once: true });
    if (!isCurrent()) resolve(false);
  }));
  const second = navigationQueue.enqueue(({ isCurrent, signal }) => {
    order.push('second');
    assert.equal(signal.aborted, false);
    return isCurrent();
  });

  assert.deepEqual(order, ['first-start', 'first-cancelled', 'second']);
  assert.equal(firstSignal.aborted, true);
  assert.deepEqual(await Promise.all([first, second]), [false, true]);
  assert.deepEqual(order, ['first-start', 'first-cancelled', 'second']);
});

test('a failed navigation is reported and does not block later requests', async () => {
  const errors = [];
  const navigationQueue = createPlaybackNavigationQueue(error => errors.push(error.message));
  const order = [];

  assert.equal(await navigationQueue.enqueue(() => {
    throw new Error('load failed');
  }), false);
  await navigationQueue.enqueue(() => order.push('next request'));

  assert.deepEqual(errors, ['load failed']);
  assert.deepEqual(order, ['next request']);
});

test('stale account snapshots do not replace a locally changed queue', () => {
  assert.equal(hasLocalAccountQueueChanges([], [], true), false);
  assert.equal(hasLocalAccountQueueChanges(['local'], [], true), true);
  assert.equal(hasLocalAccountQueueChanges(['local'], [], false), true);
  assert.equal(hasLocalAccountQueueChanges([], [], false), false);
  assert.equal(hasLocalAccountQueueChanges(['same'], ['same'], true), false);
  assert.equal(hasLocalAccountQueueChanges(['new'], ['old'], true), true);
});

test('account queue snapshots reject stale revisions and conflicting equal revisions', () => {
  const current = {
    currentRevision: 7,
    currentSongIds: ['a', 'b'],
    currentSourceSongIds: ['c'],
    currentQueueName: 'GENERAL',
    hasCachedSnapshot: true
  };

  assert.equal(shouldApplyAccountQueueSnapshot({
    ...current,
    revision: 6,
    songIds: ['older'],
    sourceSongIds: [],
    queueName: 'GENERAL'
  }), false);
  assert.equal(shouldApplyAccountQueueSnapshot({
    ...current,
    revision: 7,
    songIds: ['a', 'b'],
    sourceSongIds: ['c'],
    queueName: 'GENERAL'
  }), true);
  assert.equal(shouldApplyAccountQueueSnapshot({
    ...current,
    revision: 7,
    songIds: ['stale'],
    sourceSongIds: ['c'],
    queueName: 'GENERAL'
  }), false);
  assert.equal(shouldApplyAccountQueueSnapshot({
    ...current,
    revision: 8,
    songIds: ['new'],
    sourceSongIds: [],
    queueName: 'GENERAL'
  }), true);
  assert.equal(shouldApplyAccountQueueSnapshot({
    ...current,
    hasCachedSnapshot: false,
    revision: 7,
    songIds: ['a'],
    sourceSongIds: [],
    queueName: 'GENERAL'
  }), true);
});

test('account queue snapshot fingerprint captures order and source identity', () => {
  const snapshot = {
    songIds: ['a', 'b'],
    sourceSongIds: ['c'],
    queueName: 'GENERAL'
  };
  assert.equal(getAccountQueueSnapshotFingerprint(snapshot), getAccountQueueSnapshotFingerprint(snapshot));
  assert.notEqual(getAccountQueueSnapshotFingerprint(snapshot), getAccountQueueSnapshotFingerprint({
    ...snapshot,
    songIds: ['b', 'a']
  }));
  assert.notEqual(getAccountQueueSnapshotFingerprint(snapshot), getAccountQueueSnapshotFingerprint({
    ...snapshot,
    sourceSongIds: ['different']
  }));
});

test('account queue wraps to the beginning only after its current source reaches the end', () => {
  assert.deepEqual(getQueueIndicesWithWrap([0, 1, 2], 1), [2]);
  assert.deepEqual(getQueueIndicesWithWrap([0, 1, 2], 2), [0, 1]);
  assert.deepEqual(getQueueIndicesWithWrap([2], 2), []);
  assert.deepEqual(getQueueIndicesWithWrap([0, 1, 2], 8), [0, 1, 2]);
});

test('account queue play requests accept older revisions when membership remains current', () => {
  const request = {
    requestedRevision: 12,
    currentRevision: 12,
    songId: 'song-b',
    songIds: ['song-a', 'song-b']
  };

  assert.equal(isCurrentAccountQueuePlayRequest(request), true);
  assert.equal(isCurrentAccountQueuePlayRequest({ ...request, requestedRevision: 11 }), true);
  assert.equal(isCurrentAccountQueuePlayRequest({ ...request, requestedRevision: '10' }), false);
  assert.equal(isCurrentAccountQueuePlayRequest({ ...request, songId: 'removed-song' }), false);
  assert.equal(isCurrentAccountQueuePlayRequest({ ...request, requestedRevision: undefined }), false);
});

test('shuffle completion preserves later tracks when a catalog refresh already removed the selected track', () => {
  const queueAfterRefresh = ['skipped-unplayable-track', 'later-track'];
  const consumedBeforeRefresh = ['skipped-unplayable-track', 'selected-track'];

  assert.deepEqual(
    removeQueuedTrackIds(queueAfterRefresh, consumedBeforeRefresh),
    ['later-track']
  );
});

test('playback takeover keeps the existing shuffle order and removes missing or current tracks', () => {
  assert.deepEqual(
    preserveShuffleTrackIds(
      ['third', 'current', 'missing', 'first', 'third'],
      ['first', 'current', 'third', 'new'],
      'current'
    ),
    ['third', 'first']
  );
});

test('getQueueAdvanceCount identifies only prefix consumption', () => {
  assert.equal(getQueueAdvanceCount(['a', 'b', 'c'], ['b', 'c']), 1);
  assert.equal(getQueueAdvanceCount(['a', 'b', 'c'], ['c']), 2);
  assert.equal(getQueueAdvanceCount(['a', 'b'], ['a', 'b']), 0);
  assert.equal(getQueueAdvanceCount(['a', 'b'], ['a', 'c']), null);
  assert.equal(getQueueAdvanceCount(['a'], ['a', 'b']), null);
});

test('playback history follows track IDs when the catalog order changes', () => {
  assert.deepEqual(remapPlaybackHistory([
    { index: 0, trackId: 'song-y', source: 'regular' },
    { index: 1, trackId: 'removed-song', source: 'shuffle' }
  ], ['song-z', 'song-y']), [
    { index: 1, trackId: 'song-y', source: 'regular' }
  ]);
});

test('account queue advances apply compact deltas only at the next revision', () => {
  assert.deepEqual(applyAccountQueueAdvance({
    revision: 8,
    currentRevision: 7,
    count: 1,
    sourceCount: 2,
    songIds: ['custom-a', 'custom-b'],
    sourceSongIds: ['source-a', 'source-b', 'source-c']
  }), {
    revision: 8,
    songIds: ['custom-b'],
    sourceSongIds: ['source-c']
  });
  assert.equal(applyAccountQueueAdvance({
    revision: 9,
    currentRevision: 7,
    count: 0,
    sourceCount: 1,
    songIds: ['custom-a'],
    sourceSongIds: ['source-a']
  }), null);
});

test('pending playback takeover intent survives server transfer-pending state', () => {
  const intent = { requestId: 'request-1', songId: 'song-1' };

  assert.equal(shouldRetryPendingPlaybackTakeover({ intent }), true);
  assert.equal(shouldRetryPendingPlaybackTakeover({
    intent: null,
    playback: { deviceId: 'phone', transferPending: true }
  }), false);
});

test('pending playback takeover normalizes legacy IDs and validates persisted requests', () => {
  assert.deepEqual(normalizePendingPlaybackTakeover('song-1'), {
    requestId: '',
    songId: 'song-1',
    resumeAfterTransfer: true,
    createdAt: 0
  });
  assert.deepEqual(normalizePendingPlaybackTakeover({
    requestId: 'request-1',
    songId: ' song-1 ',
    resumeAfterTransfer: false,
    createdAt: 123
  }), {
    requestId: 'request-1',
    songId: 'song-1',
    resumeAfterTransfer: false,
    createdAt: 123
  });
  assert.equal(normalizePendingPlaybackTakeover({ songId: '' }), null);
});

test('only the matching server confirmation completes a pending takeover', () => {
  const intent = {
    requestId: 'request-1',
    songId: 'song-1',
    resumeAfterTransfer: true
  };
  const playback = {
    transferRequestId: 'request-1',
    deviceId: 'desktop',
    songId: 'song-1',
    isPlaying: true,
    transferPending: false
  };

  assert.equal(isPendingPlaybackTakeoverConfirmed(intent, playback, 'desktop'), true);
  assert.equal(isPendingPlaybackTakeoverConfirmed(intent, {
    ...playback,
    transferRequestId: 'older-request'
  }, 'desktop'), false);
  assert.equal(isPendingPlaybackTakeoverConfirmed(intent, {
    ...playback,
    transferPending: true
  }, 'desktop'), false);
});

test('authoritative transfer preserves the requesting device playback state', () => {
  assert.equal(getPlaybackTransferResumeState({
    authoritative: true,
    requestedResumeAfterTransfer: true,
    sourceIsPlaying: false
  }), true);
  assert.equal(getPlaybackTransferResumeState({
    authoritative: true,
    requestedResumeAfterTransfer: false,
    sourceIsPlaying: true
  }), false);
  assert.equal(getPlaybackTransferResumeState({
    authoritative: false,
    requestedResumeAfterTransfer: true,
    sourceIsPlaying: false
  }), false);
});

test('playback transfer locks expire only after their recovery window', () => {
  assert.equal(isPlaybackTransferLockExpired(1000, 1000), false);
  assert.equal(isPlaybackTransferLockExpired(1000, 1000 + 120000), false);
  assert.equal(isPlaybackTransferLockExpired(1000, 1000 + 150000), true);
  assert.equal(isPlaybackTransferLockExpired(NaN, 1000), true);
});

test('a transfer is confirmed only while its exact target state remains current', () => {
  const transfer = {
    transferId: 'transfer-current',
    targetDeviceId: 'device-target',
    shouldResumeAfterTransfer: true
  };
  const committedPlayback = {
    transferId: transfer.transferId,
    deviceId: transfer.targetDeviceId,
    transferPending: false,
    isPlaying: true
  };

  assert.equal(isPlaybackTransferConfirmed(committedPlayback, transfer), true);
  assert.equal(isPlaybackTransferConfirmed({
    ...committedPlayback,
    transferId: 'transfer-newer'
  }, transfer), false);
  assert.equal(isPlaybackTransferConfirmed({
    ...committedPlayback,
    deviceId: 'device-other'
  }, transfer), false);
  assert.equal(isPlaybackTransferConfirmed({
    ...committedPlayback,
    transferPending: true
  }, transfer), false);
  assert.equal(isPlaybackTransferConfirmed(committedPlayback, {}), false);
});

test('duplicate transfer commands share one activation and its result', async () => {
  const runTransfer = createPlaybackTransferSingleFlight();
  let activationCount = 0;
  let completeActivation;
  const activate = () => {
    activationCount += 1;
    return new Promise(resolve => {
      completeActivation = resolve;
    });
  };

  const first = runTransfer('transfer-1', activate);
  const duplicate = runTransfer('transfer-1', activate);
  await Promise.resolve();

  assert.equal(activationCount, 1);
  completeActivation({ success: true });
  assert.deepEqual(await Promise.all([first, duplicate]), [
    { success: true },
    { success: true }
  ]);
  assert.deepEqual(await runTransfer('transfer-1', activate), { success: true });
  assert.equal(activationCount, 1);
});

test('a failed transfer activation does not block a later retry', async () => {
  const runTransfer = createPlaybackTransferSingleFlight();
  let activationCount = 0;

  await assert.rejects(runTransfer('transfer-2', () => {
    activationCount += 1;
    throw new Error('temporary failure');
  }), /temporary failure/);

  assert.deepEqual(await runTransfer('transfer-2', () => {
    activationCount += 1;
    return { success: true };
  }), { success: true });
  assert.equal(activationCount, 2);
});

test('a resolved transfer failure is retried for the same transfer ID', async () => {
  const runTransfer = createPlaybackTransferSingleFlight();
  let activationCount = 0;

  assert.deepEqual(await runTransfer('transfer-retry', () => {
    activationCount += 1;
    return { success: false, error: 'temporary failure' };
  }), { success: false, error: 'temporary failure' });

  assert.deepEqual(await runTransfer('transfer-retry', () => {
    activationCount += 1;
    return { success: true };
  }), { success: true });
  assert.equal(activationCount, 2);
});

test('completed transfers discard a deferred owner update from the former device', () => {
  const deferredUpdate = {
    playback: {
      deviceId: 'desktop',
      transferId: 'transfer-3',
      transferPending: true
    }
  };

  assert.equal(isStaleDeferredPlaybackOwnerUpdate(deferredUpdate, 'transfer-3', 'phone'), true);
  assert.equal(isStaleDeferredPlaybackOwnerUpdate({
    playback: { ...deferredUpdate.playback, deviceId: 'phone' }
  }, 'transfer-3', 'phone'), false);
  assert.equal(isStaleDeferredPlaybackOwnerUpdate(deferredUpdate, 'transfer-4', 'phone'), false);
});

test('completed transfer snapshots do not reactivate the same playback transfer', () => {
  assert.equal(isNewPlaybackTransfer('transfer-3', 'transfer-3'), false);
  assert.equal(isNewPlaybackTransfer('transfer-4', 'transfer-3'), true);
  assert.equal(isNewPlaybackTransfer('transfer-3', null), true);
  assert.equal(isNewPlaybackTransfer('', null), false);
});

test('device list hides repeated disconnected names but keeps connected destinations distinct', () => {
  const devices = normalizePlaybackDeviceList([
    { deviceId: 'old-desktop-a', deviceName: 'Office PC', deviceType: 'desktop', isConnected: false },
    { deviceId: 'old-desktop-b', deviceName: '  office   pc ', deviceType: 'desktop', isConnected: false },
    { deviceId: 'desktop-new-a', deviceName: 'Office PC', deviceType: 'desktop', isConnected: true },
    { deviceId: 'desktop-new-b', deviceName: 'Office PC', deviceType: 'desktop', isConnected: true },
    { deviceId: 'phone', deviceName: 'Office PC', deviceType: 'mobile', isConnected: false },
    { deviceId: 'old-phone-a', deviceName: 'Pixel 8', deviceType: 'mobile', isConnected: false },
    { deviceId: 'old-phone-b', deviceName: 'pixel 8', deviceType: 'mobile', isConnected: false }
  ]);

  assert.equal(devices.length, 4);
  assert.deepEqual(devices.slice(0, 2).map(device => device.deviceId), [
    'desktop-new-a',
    'desktop-new-b'
  ]);
  assert.notEqual(devices[0].deviceName, devices[1].deviceName);
  assert.equal(devices.find(device => device.deviceId === 'phone').deviceId, 'phone');
  const pixelGroup = devices.find(device => device.deviceId === 'old-phone-a');
  assert.deepEqual(pixelGroup.duplicateDeviceIds, ['old-phone-a', 'old-phone-b']);
  assert.equal(pixelGroup.duplicateCount, 2);
});

test('device list supplies stable labels for records without a name', () => {
  const [device] = normalizePlaybackDeviceList([
    { deviceId: 'legacy-device-123456', deviceType: 'desktop', isConnected: false }
  ]);

  assert.equal(device.deviceName, 'Dispositivo · 123456');
});

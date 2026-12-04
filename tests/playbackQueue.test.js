import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getQueueAdvanceCount,
  isCurrentAccountQueuePlayRequest,
  selectUpcomingQueueItem
} from '../src/playbackQueue.js';
import {
  createPlaybackTransferSingleFlight,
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

test('selectUpcomingQueueItem rejects invalid indexes', () => {
  assert.equal(selectUpcomingQueueItem(['track'], -1), null);
  assert.equal(selectUpcomingQueueItem(['track'], 1), null);
  assert.equal(selectUpcomingQueueItem([], 0), null);
});

test('account queue play requests require the current revision and membership', () => {
  const request = {
    requestedRevision: 12,
    currentRevision: 12,
    songId: 'song-b',
    songIds: ['song-a', 'song-b']
  };

  assert.equal(isCurrentAccountQueuePlayRequest(request), true);
  assert.equal(isCurrentAccountQueuePlayRequest({ ...request, requestedRevision: 11 }), false);
  assert.equal(isCurrentAccountQueuePlayRequest({ ...request, requestedRevision: '10' }), false);
  assert.equal(isCurrentAccountQueuePlayRequest({ ...request, songId: 'removed-song' }), false);
  assert.equal(isCurrentAccountQueuePlayRequest({ ...request, requestedRevision: undefined }), false);
});

test('getQueueAdvanceCount identifies only prefix consumption', () => {
  assert.equal(getQueueAdvanceCount(['a', 'b', 'c'], ['b', 'c']), 1);
  assert.equal(getQueueAdvanceCount(['a', 'b', 'c'], ['c']), 2);
  assert.equal(getQueueAdvanceCount(['a', 'b'], ['a', 'b']), 0);
  assert.equal(getQueueAdvanceCount(['a', 'b'], ['a', 'c']), null);
  assert.equal(getQueueAdvanceCount(['a'], ['a', 'b']), null);
});

test('pending playback takeovers do not replace another connected device owner', () => {
  const playback = { deviceId: 'phone', isPlaying: true };
  const devices = [{ deviceId: 'phone', isConnected: true }];

  assert.equal(shouldRetryPendingPlaybackTakeover({ playback, devices, deviceId: 'desktop' }), false);
  assert.equal(shouldRetryPendingPlaybackTakeover({
    playback: { ...playback, isPlaying: false },
    devices,
    deviceId: 'desktop'
  }), false);
});

test('pending playback takeovers can resume when no competing owner is active', () => {
  assert.equal(shouldRetryPendingPlaybackTakeover({ playback: null, deviceId: 'desktop' }), true);
  assert.equal(shouldRetryPendingPlaybackTakeover({
    playback: { deviceId: 'desktop', isPlaying: true },
    deviceId: 'desktop'
  }), true);
  assert.equal(shouldRetryPendingPlaybackTakeover({
    playback: { deviceId: 'phone', isPlaying: false },
    devices: [{ deviceId: 'phone', isConnected: false }],
    deviceId: 'desktop'
  }), true);
  assert.equal(shouldRetryPendingPlaybackTakeover({
    playback: { deviceId: 'desktop', transferPending: true },
    deviceId: 'desktop'
  }), false);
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

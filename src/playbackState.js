export function shouldRetryPendingPlaybackTakeover({ playback, devices = [], deviceId } = {}) {
  if (playback?.transferPending === true) return false;
  if (!playback?.deviceId || playback.deviceId === deviceId) return true;
  if (playback.isPlaying !== false) return false;
  return !devices.some(device => (
    device?.deviceId === playback.deviceId
    && device.isConnected === true
  ));
}

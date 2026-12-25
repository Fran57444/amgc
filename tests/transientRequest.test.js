import test from 'node:test';
import assert from 'node:assert/strict';
import { isTransientRequestError, withTransientRetries } from '../src/transientRequest.js';

test('retries transient safe requests and returns the successful result', async () => {
  let attempts = 0;
  const result = await withTransientRetries(async () => {
    attempts += 1;
    if (attempts < 3) {
      const error = new Error('Temporary server failure');
      error.status = 503;
      throw error;
    }
    return 'ok';
  }, { retryDelayMs: 0 });

  assert.equal(result, 'ok');
  assert.equal(attempts, 3);
});

test('does not retry writes or permanent client errors', async () => {
  let writeAttempts = 0;
  await assert.rejects(withTransientRetries(async () => {
    writeAttempts += 1;
    const error = new Error('Temporary server failure');
    error.status = 503;
    throw error;
  }, { method: 'POST', retryDelayMs: 0 }));
  assert.equal(writeAttempts, 1);

  let readAttempts = 0;
  await assert.rejects(withTransientRetries(async () => {
    readAttempts += 1;
    const error = new Error('Unauthorized');
    error.status = 401;
    throw error;
  }, { retryDelayMs: 0 }));
  assert.equal(readAttempts, 1);
});

test('classifies network and server failures without retrying cancellations', () => {
  assert.equal(isTransientRequestError({ name: 'NetworkError' }), true);
  assert.equal(isTransientRequestError({ name: 'TimeoutError' }), true);
  assert.equal(isTransientRequestError({ status: 503 }), true);
  assert.equal(isTransientRequestError({ name: 'AbortError' }), false);
  assert.equal(isTransientRequestError({ status: 401 }), false);
});

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function isTransientRequestError(error) {
  const status = Number(error?.status);
  return error?.name === 'NetworkError'
    || error?.name === 'TimeoutError'
    || status === 408
    || status === 425
    || status === 429
    || status >= 500;
}

export async function withTransientRetries(operation, {
  method = 'GET',
  attempts = 3,
  retryDelayMs = 300,
  shouldRetry = isTransientRequestError,
  wait = delay
} = {}) {
  const normalizedMethod = String(method).toUpperCase();
  const maxAttempts = SAFE_METHODS.has(normalizedMethod) && Number.isInteger(attempts) && attempts > 0
    ? attempts
    : 1;
  let lastError;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt + 1 >= maxAttempts || !shouldRetry(error)) throw error;
      await wait(retryDelayMs * (attempt + 1));
    }
  }

  throw lastError;
}

function delay(milliseconds) {
  return new Promise(resolve => setTimeout(resolve, milliseconds));
}

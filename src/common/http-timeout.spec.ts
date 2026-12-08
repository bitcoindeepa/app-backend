import { isTimeoutError } from './http-timeout';

describe('isTimeoutError', () => {
  it('recognises what an aborted fetch throws', () => {
    expect(isTimeoutError(new DOMException('timed out', 'TimeoutError'))).toBe(
      true,
    );
    expect(isTimeoutError(new DOMException('aborted', 'AbortError'))).toBe(
      true,
    );
  });

  it('is false for other errors', () => {
    expect(isTimeoutError(new Error('ECONNRESET'))).toBe(false);
    expect(isTimeoutError(new TypeError('fetch failed'))).toBe(false);
    expect(isTimeoutError(null)).toBe(false);
    expect(isTimeoutError('TimeoutError')).toBe(false);
  });
});

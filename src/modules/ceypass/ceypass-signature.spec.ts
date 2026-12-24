import { nextSignatureTimestamp } from './ceypass-api.service';

describe('nextSignatureTimestamp', () => {
  it('never repeats, even within one millisecond or when the clock steps back', () => {
    const start = Date.now() + 1_000_000; // ahead of anything used so far
    const a = nextSignatureTimestamp(start);
    const b = nextSignatureTimestamp(start);
    const c = nextSignatureTimestamp(start - 5);
    expect(a).toBe(start);
    expect(b).toBe(start + 1);
    expect(c).toBe(start + 2);
    // Once the clock passes them, it is the clock again
    expect(nextSignatureTimestamp(start + 100)).toBe(start + 100);
  });
});

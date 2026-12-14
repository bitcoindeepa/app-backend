import { maskEmail } from './telegram-link-hint.service';

describe('maskEmail', () => {
  it('keeps the first character and the domain', () => {
    expect(maskEmail('ruwan@gmail.com')).toBe('r•••@gmail.com');
    expect(maskEmail('a@b.lk')).toBe('a•••@b.lk');
  });
  it('gives null for something that is not an email', () => {
    expect(maskEmail('@gmail.com')).toBeNull();
    expect(maskEmail('ruwan@')).toBeNull();
    expect(maskEmail('ruwan')).toBeNull();
  });
});

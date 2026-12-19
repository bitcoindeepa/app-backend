import {
  CeyPassOidcService,
  ceypassScopes,
  ceypassWebScopes,
  codeChallengeOf,
  newCodeVerifier,
} from './ceypass-oidc.service';

describe('CeyPassOidcService.start', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env.CEYPASS_URL = 'https://pass.example.test';
    process.env.CEYPASS_CLIENT_ID = 'bd-client';
    process.env.BASE_URL = 'https://api.example.test';
    process.env.APP_URL = 'https://app.example.test';
  });
  afterEach(() => {
    process.env = { ...env };
  });

  it('makes its own PKCE pair and never forces consent by default', () => {
    const url = new URL(new CeyPassOidcService().start({ returnTo: '/' }).url);
    expect(url.searchParams.get('code_challenge')).toMatch(
      /^[A-Za-z0-9_-]{43}$/,
    );
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.has('prompt')).toBe(false);
  });

  it('uses a verifier made earlier, and asks for consent when told to', () => {
    const codeVerifier = newCodeVerifier();
    const url = new URL(
      new CeyPassOidcService().start({
        returnTo: '/',
        codeVerifier,
        forceConsent: true,
      }).url,
    );
    expect(url.searchParams.get('code_challenge')).toBe(
      codeChallengeOf(codeVerifier),
    );
    expect(url.searchParams.get('prompt')).toBe('consent');
  });

  it('computes the RFC 7636 S256 challenge', () => {
    // RFC 7636 appendix B
    expect(codeChallengeOf('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
    expect(newCodeVerifier()).toMatch(/^[A-Za-z0-9_-]{64}$/);
  });

  describe('wallet.transfer (CEYPASS_WALLET_PAYMENTS)', () => {
    const scopeOf = () =>
      new URL(
        new CeyPassOidcService().start({ returnTo: '/' }).url,
      ).searchParams
        .get('scope')!
        .split(' ');

    it('is not asked for unless turned on', () => {
      delete process.env.CEYPASS_WALLET_PAYMENTS;
      expect(scopeOf()).not.toContain('wallet.transfer');
      process.env.CEYPASS_WALLET_PAYMENTS = 'false';
      expect(scopeOf()).not.toContain('wallet.transfer');
    });

    it('is asked for by the browser sign-in when on, next to the rest', () => {
      process.env.CEYPASS_WALLET_PAYMENTS = 'true';
      const scopes = scopeOf();
      expect(scopes).toEqual([
        ...ceypassScopes(),
        'telegram',
        'wallet.transfer',
      ]);
    });

    it('is never part of what the Mini App launch waits for', () => {
      process.env.CEYPASS_WALLET_PAYMENTS = 'true';
      expect(ceypassScopes()).not.toContain('wallet.transfer');
    });

    it('is asked for once when CEYPASS_SCOPE already names it', () => {
      process.env.CEYPASS_WALLET_PAYMENTS = 'true';
      process.env.CEYPASS_SCOPE = 'openid contact wallet.transfer telegram';
      expect(ceypassWebScopes()).toEqual([
        'openid',
        'contact',
        'wallet.transfer',
        'telegram',
      ]);
    });
  });
});

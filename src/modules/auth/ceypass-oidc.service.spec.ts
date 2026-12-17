import {
  CeyPassOidcService,
  codeChallengeOf,
  newCodeVerifier,
  withoutNewMember,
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
});

describe('withoutNewMember', () => {
  it('drops only our marker, keeping the rest of the path', () => {
    expect(withoutNewMember('/dashboard?tab=wallet&new_member=1')).toBe(
      '/dashboard?tab=wallet',
    );
    expect(withoutNewMember('/dashboard?new_member=1&new_member=2#top')).toBe(
      '/dashboard#top',
    );
  });

  it('leaves any other path exactly as it is', () => {
    for (const path of ['/', '/dashboard?q=a%20b', '/x?new_members=1']) {
      expect(withoutNewMember(path)).toBe(path);
    }
  });
});

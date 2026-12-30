import { HttpException, HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DiditService, DiditShareError } from './didit.service';

function makeService(env: Record<string, string> = {}) {
  return new DiditService(
    new ConfigService({
      DIDIT_API_KEY: 'api-key',
      DIDIT_WORKFLOW_ID: 'wf-1',
      DIDIT_REDIRECT_URL: 'https://app.test/kyc-done',
      DIDIT_BASE_URL: 'https://didit.test',
      ...env,
    }),
  );
}

const status = (e: unknown) => (e as HttpException).getStatus();

describe('DiditService', () => {
  let fetchSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest.spyOn(globalThis, 'fetch');
  });
  afterEach(() => fetchSpy.mockRestore());

  describe('createVerificationSession', () => {
    it('creates a v3 session for the user', async () => {
      fetchSpy.mockResolvedValue(
        Response.json({ session_id: 's1', url: 'https://verify/s1' }),
      );
      await expect(
        makeService().createVerificationSession('100000001'),
      ).resolves.toEqual({ session_id: 's1', url: 'https://verify/s1' });

      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://didit.test/v3/session/');
      expect(init.method).toBe('POST');
      expect((init.headers as Record<string, string>)['x-api-key']).toBe(
        'api-key',
      );
      expect(JSON.parse(init.body as string)).toEqual({
        workflow_id: 'wf-1',
        vendor_data: '100000001',
        callback: 'https://app.test/kyc-done',
      });
    });

    it('is unavailable (503) without API key or workflow', async () => {
      const envs: Record<string, string>[] = [
        { DIDIT_API_KEY: '' },
        { DIDIT_WORKFLOW_ID: '' },
      ];
      for (const env of envs) {
        const err = await makeService(env)
          .createVerificationSession('1')
          .catch((e: unknown) => e);
        expect(status(err)).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('passes through the Didit error status', async () => {
      fetchSpy.mockResolvedValue(
        new Response('bad key', { status: 403, statusText: 'Forbidden' }),
      );
      const err = await makeService()
        .createVerificationSession('1')
        .catch((e: unknown) => e);
      expect(status(err)).toBe(403);
    });

    it('maps network errors to 500', async () => {
      fetchSpy.mockRejectedValue(new TypeError('fetch failed'));
      const err = await makeService()
        .createVerificationSession('1')
        .catch((e: unknown) => e);
      expect(status(err)).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    });
  });

  describe('getSession', () => {
    it('returns status and resume URL', async () => {
      fetchSpy.mockResolvedValue(
        Response.json({ status: 'In Progress', session_url: 'https://v/s1' }),
      );
      await expect(makeService().getSession('s1')).resolves.toEqual({
        status: 'In Progress',
        url: 'https://v/s1',
        verifiedName: null,
        documentExpiresOn: null,
      });
      expect(fetchSpy.mock.calls[0][0]).toBe(
        'https://didit.test/v3/session/s1/decision/',
      );
    });

    it('falls back to `url` and nulls', async () => {
      fetchSpy.mockResolvedValueOnce(Response.json({ url: 'https://v/s2' }));
      await expect(makeService().getSession('s2')).resolves.toEqual({
        status: null,
        url: 'https://v/s2',
        verifiedName: null,
        documentExpiresOn: null,
      });
    });

    it('returns the name read from the ID once approved', async () => {
      fetchSpy.mockResolvedValueOnce(
        Response.json({
          status: 'Approved',
          id_verifications: [{ first_name: 'Amal', last_name: 'Perera' }],
        }),
      );
      await expect(makeService().getSession('s3')).resolves.toMatchObject({
        status: 'Approved',
        verifiedName: 'Amal Perera',
      });
    });

    it('returns null when Didit does not know the session', async () => {
      fetchSpy.mockResolvedValue(new Response('', { status: 404 }));
      await expect(makeService().getSession('gone')).resolves.toBeNull();
    });

    it('throws on other errors', async () => {
      fetchSpy.mockResolvedValue(new Response('', { status: 500 }));
      const err = await makeService()
        .getSession('s1')
        .catch((e: unknown) => e);
      expect(status(err)).toBe(500);
    });
  });

  describe('timeouts (#99)', () => {
    const timeout = () =>
      Promise.reject(
        new DOMException(
          'The operation was aborted due to timeout',
          'TimeoutError',
        ),
      );

    it('gives every call a timeout signal', async () => {
      fetchSpy.mockImplementation(() =>
        Promise.resolve(Response.json({ session_id: 's1' })),
      );
      const service = makeService();
      await service.createVerificationSession('1');
      await service.getSession('s1');
      for (const call of fetchSpy.mock.calls) {
        expect((call[1] as RequestInit).signal).toBeInstanceOf(AbortSignal);
      }
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it('answers 503 when Didit does not answer in time', async () => {
      fetchSpy.mockImplementation(timeout);
      const service = makeService();
      for (const call of [
        () => service.createVerificationSession('1'),
        () => service.getSession('s1'),
      ]) {
        const err = await call().catch((e: unknown) => e);
        expect(status(err)).toBe(HttpStatus.SERVICE_UNAVAILABLE);
      }
    });
  });
  describe('createShareToken', () => {
    it('mints a share token for the receiving application', async () => {
      fetchSpy.mockResolvedValue(
        Response.json({
          share_token: 'jwt.share',
          for_application_id: 'app-2',
          session_kind: 'user',
        }),
      );
      await expect(
        makeService().createShareToken('sess-1', 'app-2'),
      ).resolves.toBe('jwt.share');
      const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://didit.test/v3/session/sess-1/share/');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body as string)).toEqual({
        for_application_id: 'app-2',
        ttl_in_seconds: 600,
      });
    });

    it('throws with the status on a refusal, 0 on no answer', async () => {
      fetchSpy.mockResolvedValueOnce(
        Response.json({ detail: 'not finished' }, { status: 400 }),
      );
      await expect(
        makeService().createShareToken('sess-1', 'app-2'),
      ).rejects.toMatchObject({ status: 400 });
      fetchSpy.mockRejectedValueOnce(new TypeError('fetch failed'));
      const error = await makeService()
        .createShareToken('sess-1', 'app-2')
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DiditShareError);
      expect((error as DiditShareError).status).toBe(0);
    });

    it('refuses an answer without a token', async () => {
      fetchSpy.mockResolvedValue(Response.json({}));
      await expect(
        makeService().createShareToken('sess-1', 'app-2'),
      ).rejects.toMatchObject({ status: 502 });
    });
  });
});

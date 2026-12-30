import {
  createDecipheriv,
  createECDH,
  createHmac,
  createPublicKey,
  verify,
} from 'node:crypto';
import {
  buildPushRequest,
  checkVapidKeys,
  encryptPayload,
  generateVapidKeys,
  MAX_PAYLOAD_BYTES,
  vapidToken,
} from './web-push';

const b64u = (value: string) => Buffer.from(value, 'base64url');

/** Decrypt as the browser does (RFC 8291 §3.4), to check our output end to end */
function decrypt(
  body: Buffer,
  uaKeys: ReturnType<typeof createECDH>,
  auth: Buffer,
) {
  const hkdf = (
    salt: Buffer,
    ikm: Buffer,
    info: string | Buffer,
    length: number,
  ) =>
    createHmac('sha256', createHmac('sha256', salt).update(ikm).digest())
      .update(Buffer.concat([Buffer.from(info), Buffer.from([1])]))
      .digest()
      .subarray(0, length);
  const salt = body.subarray(0, 16);
  const idLength = body[20];
  const asPublic = body.subarray(21, 21 + idLength);
  const ciphertext = body.subarray(21 + idLength);
  const ikm = hkdf(
    auth,
    uaKeys.computeSecret(asPublic),
    Buffer.concat([
      Buffer.from('WebPush: info\0'),
      uaKeys.getPublicKey(),
      asPublic,
    ]),
    32,
  );
  const decipher = createDecipheriv(
    'aes-128-gcm',
    hkdf(salt, ikm, 'Content-Encoding: aes128gcm\0', 16),
    hkdf(salt, ikm, 'Content-Encoding: nonce\0', 12),
  );
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const plain = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  expect(plain[plain.length - 1]).toBe(2); // last record, no padding
  return { plain: plain.subarray(0, -1), recordSize: body.readUInt32BE(16) };
}

describe('Web Push encryption (RFC 8291)', () => {
  it("reproduces the RFC's example message", () => {
    // RFC 8291 Appendix A
    const body = encryptPayload(
      Buffer.from('When I grow up, I want to be a watermelon'),
      {
        p256dh:
          'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
      {
        asPrivateKey: b64u('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
        salt: b64u('DGv6ra1nlYgDCS1FRnbzlw'),
      },
    );
    expect(body.toString('base64url')).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    );
  });

  it('a browser decrypts it, with a fresh key and salt each time', () => {
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const auth = Buffer.alloc(16, 9);
    const target = {
      p256dh: ua.getPublicKey().toString('base64url'),
      auth: auth.toString('base64url'),
    };
    const payload = Buffer.from(JSON.stringify({ title: 'Bitcoin bought' }));
    const a = encryptPayload(payload, target);
    const b = encryptPayload(payload, target);
    expect(a.equals(b)).toBe(false);
    const { plain, recordSize } = decrypt(a, ua, auth);
    expect(plain.toString()).toBe('{"title":"Bitcoin bought"}');
    expect(recordSize).toBe(4096);
  });

  it('refuses bad keys and payloads over one record', () => {
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const target = {
      p256dh: ua.getPublicKey().toString('base64url'),
      auth: Buffer.alloc(16).toString('base64url'),
    };
    expect(() =>
      encryptPayload(Buffer.alloc(MAX_PAYLOAD_BYTES + 1), target),
    ).toThrow('too large');
    expect(() =>
      encryptPayload(Buffer.from('x'), { ...target, p256dh: 'AAAA' }),
    ).toThrow('p256dh');
    expect(() =>
      encryptPayload(Buffer.from('x'), { ...target, auth: 'AAAA' }),
    ).toThrow('auth');
  });
});

describe('VAPID (RFC 8292)', () => {
  const keys = {
    ...generateVapidKeys(),
    subject: 'mailto:support@bitcoindeepa.com',
  };

  it('makes key pairs in the web-push format', () => {
    for (let i = 0; i < 50; i++) {
      const pair = generateVapidKeys();
      expect(pair.publicKey).toMatch(/^B[A-Za-z0-9_-]{86}$/);
      expect(pair.privateKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(() => checkVapidKeys({ ...pair, subject: 'x' })).not.toThrow();
    }
  });

  it("refuses a private key that is not the public key's", () => {
    expect(() =>
      checkVapidKeys({ ...keys, privateKey: generateVapidKeys().privateKey }),
    ).toThrow('does not match');
  });

  it('signs a token the push service can verify with our public key', () => {
    const now = Date.UTC(2026, 11, 15);
    const token = vapidToken('https://fcm.googleapis.com', keys, now);
    const [header, claims, signature] = token.split('.');
    expect(JSON.parse(b64u(header).toString())).toEqual({
      typ: 'JWT',
      alg: 'ES256',
    });
    expect(JSON.parse(b64u(claims).toString())).toEqual({
      aud: 'https://fcm.googleapis.com',
      exp: now / 1000 + 12 * 60 * 60,
      sub: 'mailto:support@bitcoindeepa.com',
    });
    const pub = b64u(keys.publicKey);
    const publicKey = createPublicKey({
      format: 'jwk',
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: pub.subarray(1, 33).toString('base64url'),
        y: pub.subarray(33).toString('base64url'),
      },
    });
    expect(
      verify(
        'sha256',
        Buffer.from(`${header}.${claims}`),
        { key: publicKey, dsaEncoding: 'ieee-p1363' },
        b64u(signature),
      ),
    ).toBe(true);
  });

  it('builds the request: VAPID auth for the endpoint origin, aes128gcm body', () => {
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const request = buildPushRequest(
      {
        endpoint: 'https://fcm.googleapis.com/fcm/send/abc:def',
        p256dh: ua.getPublicKey().toString('base64url'),
        auth: Buffer.alloc(16, 1).toString('base64url'),
      },
      '{"title":"x"}',
      keys,
      { ttlSeconds: 86400, urgency: 'high' },
    );
    expect(request.url).toBe('https://fcm.googleapis.com/fcm/send/abc:def');
    expect(request.headers).toMatchObject({
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '86400',
      Urgency: 'high',
    });
    const match = /^vapid t=([^,]+), k=(.+)$/.exec(
      request.headers.Authorization,
    );
    expect(match?.[2]).toBe(keys.publicKey);
    const claims = JSON.parse(b64u(match![1].split('.')[1]).toString());
    expect(claims.aud).toBe('https://fcm.googleapis.com');
    expect(
      decrypt(request.body, ua, Buffer.alloc(16, 1)).plain.toString(),
    ).toBe('{"title":"x"}');
  });
});

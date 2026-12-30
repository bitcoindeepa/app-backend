import {
  createECDH,
  createHmac,
  createCipheriv,
  createPrivateKey,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto';

/**
 * Web Push without a library: the message encryption of RFC 8291 (aes128gcm,
 * RFC 8188) and the VAPID sender identity of RFC 8292, on node:crypto.
 * CeyFi does the same with the `web-push` package; the keys are the same
 * format (base64url: a 65-byte uncompressed P-256 public key and its 32-byte
 * private scalar), so `npx web-push generate-vapid-keys` or
 * `bun run push:vapid-keys` both make a pair.
 */

export interface PushTarget {
  endpoint: string;
  /** PushSubscription keys.p256dh (base64url) */
  p256dh: string;
  /** PushSubscription keys.auth (base64url) */
  auth: string;
}

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  /** mailto: or https: contact the push service can reach us at */
  subject: string;
}

export interface PushRequest {
  url: string;
  headers: Record<string, string>;
  body: Buffer;
}

/** Record size we declare; our payloads are one record, far below it */
const RECORD_SIZE = 4096;
/** One record holds the payload, a delimiter byte and the 16-byte tag */
export const MAX_PAYLOAD_BYTES = RECORD_SIZE - 17;

const b64u = (value: string) => Buffer.from(value, 'base64url');

/** HKDF-SHA256 for outputs of at most 32 bytes (one block) */
function hkdf(salt: Buffer, ikm: Buffer, info: Buffer, length: number) {
  const prk = createHmac('sha256', salt).update(ikm).digest();
  return createHmac('sha256', prk)
    .update(Buffer.concat([info, Buffer.from([1])]))
    .digest()
    .subarray(0, length);
}

/**
 * Encrypt `payload` for one subscription (RFC 8291 §3.4, one aes128gcm
 * record). `asPrivateKey` and `salt` are only passed by tests (the RFC's
 * example); normally both are fresh for every message.
 */
export function encryptPayload(
  payload: Buffer,
  target: Pick<PushTarget, 'p256dh' | 'auth'>,
  fixed?: { asPrivateKey: Buffer; salt: Buffer },
): Buffer {
  if (payload.length > MAX_PAYLOAD_BYTES) {
    throw new Error(`Push payload too large (${payload.length} bytes)`);
  }
  const uaPublic = b64u(target.p256dh);
  const authSecret = b64u(target.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) {
    throw new Error('Invalid p256dh key');
  }
  if (authSecret.length < 16) throw new Error('Invalid auth secret');

  const ecdh = createECDH('prime256v1');
  if (fixed) ecdh.setPrivateKey(fixed.asPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(uaPublic);

  const ikm = hkdf(
    authSecret,
    sharedSecret,
    Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]),
    32,
  );
  const salt = fixed?.salt ?? randomBytes(16);
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12);

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  // 0x02: the last (and only) record, no padding
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([payload, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, ciphertext]);
}

function vapidPrivateKey(keys: VapidKeys): KeyObject {
  const pub = b64u(keys.publicKey);
  const d = b64u(keys.privateKey);
  if (pub.length !== 65 || pub[0] !== 4 || d.length !== 32) {
    throw new Error('Invalid VAPID keys');
  }
  return createPrivateKey({
    format: 'jwk',
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: d.toString('base64url'),
      x: pub.subarray(1, 33).toString('base64url'),
      y: pub.subarray(33, 65).toString('base64url'),
    },
  });
}

/** Throws when the pair is malformed or the private key isn't the public key's */
export function checkVapidKeys(keys: VapidKeys): void {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(b64u(keys.privateKey));
  if (!ecdh.getPublicKey().equals(b64u(keys.publicKey))) {
    throw new Error('VAPID private key does not match the public key');
  }
  vapidPrivateKey(keys);
}

/** The VAPID JWT (ES256) for one push service origin, valid 12 hours */
export function vapidToken(
  audience: string,
  keys: VapidKeys,
  now = Date.now(),
): string {
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ typ: 'JWT', alg: 'ES256' })}.${encode({
    aud: audience,
    exp: Math.floor(now / 1000) + 12 * 60 * 60,
    sub: keys.subject,
  })}`;
  const signature = sign('sha256', Buffer.from(unsigned), {
    key: vapidPrivateKey(keys),
    dsaEncoding: 'ieee-p1363',
  });
  return `${unsigned}.${signature.toString('base64url')}`;
}

/** The HTTP request that delivers `payload` to one subscription */
export function buildPushRequest(
  target: PushTarget,
  payload: string,
  keys: VapidKeys,
  options: {
    ttlSeconds: number;
    urgency: 'very-low' | 'low' | 'normal' | 'high';
  },
): PushRequest {
  const audience = new URL(target.endpoint).origin;
  return {
    url: target.endpoint,
    headers: {
      Authorization: `vapid t=${vapidToken(audience, keys)}, k=${keys.publicKey}`,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(options.ttlSeconds),
      Urgency: options.urgency,
    },
    body: encryptPayload(Buffer.from(payload, 'utf8'), target),
  };
}

/** A new VAPID key pair (base64url), for `bun run push:vapid-keys` */
export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    publicKey: ecdh.getPublicKey().toString('base64url'),
    // Left-pad: a scalar with leading zero bytes comes back shorter
    privateKey: Buffer.concat([
      Buffer.alloc(32 - ecdh.getPrivateKey().length),
      ecdh.getPrivateKey(),
    ]).toString('base64url'),
  };
}

import {
  createCipheriv,
  createDecipheriv,
  createECDH,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
} from 'node:crypto';

/**
 * Web Push without a library (BUILD-PLAN B10):
 *  - RFC 8291 message encryption with the "aes128gcm" content coding (RFC 8188), so the push
 *    service (Google, Mozilla, Apple, Microsoft) only ever carries ciphertext;
 *  - RFC 8292 VAPID: an ES256 JWT that proves the push came from this server's key pair.
 * Keys travel as unpadded base64url: the public key is the 65-byte uncompressed P-256 point,
 * the private key the 32-byte scalar.
 */

const b64u = (b: Buffer | Uint8Array) => Buffer.from(b).toString('base64url');
const unb64u = (s: string) => Buffer.from(s, 'base64url');

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  /** "mailto:…" or "https://…": who push services contact about abuse. */
  subject: string;
}

export interface PushSubscriptionKeys {
  endpoint: string;
  /** Browser's P-256 public key (65 bytes, base64url). */
  p256dh: string;
  /** Browser's 16-byte auth secret (base64url). */
  auth: string;
}

export function generateVapidKeys(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}

/** True for a well-formed key pair whose public half matches the private one. */
export function isValidVapidKeyPair(publicKey: string, privateKey: string): boolean {
  try {
    const d = unb64u(privateKey);
    const pub = unb64u(publicKey);
    if (d.length !== 32 || pub.length !== 65 || pub[0] !== 4) return false;
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(d);
    return ecdh.getPublicKey().equals(pub);
  } catch {
    return false;
  }
}

function jwkFromRaw(privateKey: string) {
  const d = unb64u(privateKey);
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(d);
  const pub = ecdh.getPublicKey();
  return createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      d: b64u(d),
      x: b64u(pub.subarray(1, 33)),
      y: b64u(pub.subarray(33, 65)),
    },
    format: 'jwk',
  });
}

/**
 * The `Authorization` header for one push request. `aud` is the push service origin; the token
 * lives at most 24 h (RFC 8292 §2), 12 h here.
 */
export function vapidAuthorization(
  endpoint: string,
  keys: VapidKeys,
  nowSeconds = Math.floor(Date.now() / 1000),
  ttlSeconds = 12 * 3600,
): string {
  const aud = new URL(endpoint).origin;
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(
    Buffer.from(
      JSON.stringify({ aud, exp: nowSeconds + Math.min(ttlSeconds, 86_400), sub: keys.subject }),
    ),
  );
  const input = `${header}.${claims}`;
  const sig = cryptoSign('sha256', Buffer.from(input), {
    key: jwkFromRaw(keys.privateKey),
    dsaEncoding: 'ieee-p1363',
  });
  return `vapid t=${input}.${b64u(sig)}, k=${keys.publicKey}`;
}

/** Receiving side of VAPID (tests and the local fake push service): returns the claims or null. */
export function verifyVapidAuthorization(
  header: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): { aud: string; sub: string; publicKey: string } | null {
  const m =
    /^vapid t=([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+),\s*k=([A-Za-z0-9_-]+)$/.exec(
      header.trim(),
    );
  if (!m) return null;
  const [, h, c, s, k] = m as unknown as [string, string, string, string, string];
  try {
    const pub = unb64u(k);
    const key = createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) },
      format: 'jwk',
    });
    if (
      !cryptoVerify(
        'sha256',
        Buffer.from(`${h}.${c}`),
        { key, dsaEncoding: 'ieee-p1363' },
        unb64u(s),
      )
    )
      return null;
    const claims = JSON.parse(unb64u(c).toString('utf8')) as {
      aud?: unknown;
      exp?: unknown;
      sub?: unknown;
    };
    if (
      typeof claims.aud !== 'string' ||
      typeof claims.sub !== 'string' ||
      typeof claims.exp !== 'number'
    )
      return null;
    if (claims.exp < nowSeconds || claims.exp > nowSeconds + 86_400) return null;
    return { aud: claims.aud, sub: claims.sub, publicKey: k };
  } catch {
    return null;
  }
}

function hkdf(salt: Buffer, ikm: Buffer, info: Buffer, length: number): Buffer {
  const prk = createHmac('sha256', salt).update(ikm).digest();
  return createHmac('sha256', prk)
    .update(Buffer.concat([info, Buffer.from([1])]))
    .digest()
    .subarray(0, length);
}

function derive(
  ecdhSecret: Buffer,
  auth: Buffer,
  uaPublic: Buffer,
  asPublic: Buffer,
  salt: Buffer,
) {
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = hkdf(auth, ecdhSecret, keyInfo, 32);
  return {
    cek: hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0'), 16),
    nonce: hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0'), 12),
  };
}

export const PUSH_RECORD_SIZE = 4096;
/** Most push services accept 4096 bytes of body; header (86) + tag (16) + delimiter (1). */
export const MAX_PUSH_PLAINTEXT = PUSH_RECORD_SIZE - 86 - 16 - 1;

/**
 * Encrypts one push message as a single aes128gcm record. `salt` and `asPrivateKey` exist for
 * the RFC test vector; normal calls get fresh random ones.
 */
export function encryptPushPayload(
  plaintext: Buffer | string,
  sub: Pick<PushSubscriptionKeys, 'p256dh' | 'auth'>,
  opts: { salt?: Buffer; asPrivateKey?: Buffer } = {},
): Buffer {
  const data = Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(plaintext, 'utf8');
  if (data.length > MAX_PUSH_PLAINTEXT) throw new Error('push payload too large');
  const uaPublic = unb64u(sub.p256dh);
  const auth = unb64u(sub.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('bad p256dh key');
  if (auth.length !== 16) throw new Error('bad auth secret');
  const ecdh = createECDH('prime256v1');
  if (opts.asPrivateKey) ecdh.setPrivateKey(opts.asPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const salt = opts.salt ?? randomBytes(16);
  const { cek, nonce } = derive(ecdh.computeSecret(uaPublic), auth, uaPublic, asPublic, salt);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([
    cipher.update(Buffer.concat([data, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(PUSH_RECORD_SIZE);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

/** Browser side of `encryptPushPayload` (tests and the local fake push service). */
export function decryptPushPayload(body: Buffer, uaPrivateKey: Buffer, auth: Buffer): Buffer {
  const salt = body.subarray(0, 16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  if (ct.length < 17) throw new Error('push payload too short');
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(uaPrivateKey);
  const { cek, nonce } = derive(
    ecdh.computeSecret(asPublic),
    auth,
    ecdh.getPublicKey(),
    asPublic,
    salt,
  );
  const d = createDecipheriv('aes-128-gcm', cek, nonce, { authTagLength: 16 });
  d.setAuthTag(ct.subarray(ct.length - 16));
  const out = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  let end = out.length - 1;
  while (end >= 0 && out[end] === 0) end--;
  if (out[end] !== 2) throw new Error('bad padding delimiter');
  return out.subarray(0, end);
}

export interface PushRequest {
  url: string;
  headers: Record<string, string>;
  body: Buffer;
}

/** Everything needed for the POST to the push service. */
export function buildPushRequest(
  sub: PushSubscriptionKeys,
  payload: string,
  vapid: VapidKeys,
  opts: {
    ttlSeconds?: number;
    urgency?: 'very-low' | 'low' | 'normal' | 'high';
    topic?: string;
  } = {},
): PushRequest {
  const headers: Record<string, string> = {
    Authorization: vapidAuthorization(sub.endpoint, vapid),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    TTL: String(opts.ttlSeconds ?? 3600),
    Urgency: opts.urgency ?? 'normal',
  };
  // Topic replaces an undelivered push with the same topic (≤32 base64url chars).
  if (opts.topic && /^[A-Za-z0-9_-]{1,32}$/.test(opts.topic)) headers.Topic = opts.topic;
  return { url: sub.endpoint, headers, body: encryptPushPayload(payload, sub) };
}

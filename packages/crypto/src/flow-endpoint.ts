import {
  constants,
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  generateKeyPairSync,
  privateDecrypt,
  randomBytes,
  type KeyObject,
} from 'node:crypto';

/**
 * WhatsApp Flows data endpoint encryption (Meta "Implementing your Flow endpoint"):
 *
 * - Each request carries a fresh AES-128 key, encrypted with our RSA public key (OAEP, SHA-256),
 *   the IV, and the body encrypted with AES-128-GCM (16-byte tag appended).
 * - We answer with the same AES key and the IV with every bit flipped, base64, as text/plain.
 *
 * The RSA private key is stored sealed with AES-256-GCM under a server secret (FLOW_KEYS_SECRET),
 * bound to the channel account id, so a sealed key copied to another number does not open.
 */

export class FlowDecryptError extends Error {
  constructor(message = 'flow_decrypt_failed') {
    super(message);
    this.name = 'FlowDecryptError';
  }
}

export interface FlowKeyPair {
  publicKeyPem: string;
  privateKeyPem: string;
}

/** A 2048-bit RSA key pair for one WhatsApp number. */
export function generateFlowKeyPair(): FlowKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

const SEAL_VERSION = 1;

/** Reads FLOW_KEYS_SECRET (32 bytes, base64 or hex). Returns null when it is not set. */
export function flowKeysSecret(raw = process.env.FLOW_KEYS_SECRET): Buffer | null {
  const v = (raw ?? '').trim();
  if (!v) return null;
  const buf = /^[0-9a-f]{64}$/i.test(v) ? Buffer.from(v, 'hex') : Buffer.from(v, 'base64');
  if (buf.length !== 32) throw new Error('FLOW_KEYS_SECRET must be 32 bytes (base64 or hex)');
  return buf;
}

/** version | 12-byte nonce | 16-byte tag | ciphertext, with the account id as AAD. */
export function sealFlowPrivateKey(
  secret: Buffer,
  accountId: string,
  privateKeyPem: string,
): Buffer {
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', secret, nonce);
  c.setAAD(Buffer.from(`flow-key|${accountId}`));
  const ct = Buffer.concat([c.update(privateKeyPem, 'utf8'), c.final()]);
  return Buffer.concat([Buffer.from([SEAL_VERSION]), nonce, c.getAuthTag(), ct]);
}

export function openFlowPrivateKey(secret: Buffer, accountId: string, sealed: Buffer): KeyObject {
  if (sealed.length < 30 || sealed[0] !== SEAL_VERSION)
    throw new FlowDecryptError('bad_sealed_key');
  try {
    const d = createDecipheriv('aes-256-gcm', secret, sealed.subarray(1, 13), {
      authTagLength: 16,
    });
    d.setAAD(Buffer.from(`flow-key|${accountId}`));
    d.setAuthTag(sealed.subarray(13, 29));
    const pem = Buffer.concat([d.update(sealed.subarray(29)), d.final()]);
    return createPrivateKey(pem);
  } catch {
    throw new FlowDecryptError('bad_sealed_key');
  }
}

export interface EncryptedFlowRequest {
  encrypted_flow_data: string;
  encrypted_aes_key: string;
  initial_vector: string;
}

export function isEncryptedFlowRequest(v: unknown): v is EncryptedFlowRequest {
  if (!v || typeof v !== 'object') return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.encrypted_flow_data === 'string' &&
    typeof o.encrypted_aes_key === 'string' &&
    typeof o.initial_vector === 'string'
  );
}

export interface DecryptedFlowRequest {
  body: Record<string, unknown>;
  aesKey: Buffer;
  iv: Buffer;
}

export function decryptFlowRequest(
  req: EncryptedFlowRequest,
  privateKey: KeyObject | string,
): DecryptedFlowRequest {
  let aesKey: Buffer;
  try {
    aesKey = privateDecrypt(
      { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      Buffer.from(req.encrypted_aes_key, 'base64'),
    );
  } catch {
    throw new FlowDecryptError('bad_aes_key');
  }
  if (aesKey.length !== 16) throw new FlowDecryptError('bad_aes_key');
  const iv = Buffer.from(req.initial_vector, 'base64');
  const data = Buffer.from(req.encrypted_flow_data, 'base64');
  if (iv.length !== 16 || data.length < 17) throw new FlowDecryptError('bad_payload');
  try {
    const d = createDecipheriv('aes-128-gcm', aesKey, iv, { authTagLength: 16 });
    d.setAuthTag(data.subarray(data.length - 16));
    const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
    const body = JSON.parse(plain.toString('utf8')) as unknown;
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
    return { body: body as Record<string, unknown>, aesKey, iv };
  } catch {
    throw new FlowDecryptError('bad_payload');
  }
}

/** Encrypts our answer: same key, flipped IV, base64 of ciphertext + tag. */
export function encryptFlowResponse(response: unknown, aesKey: Buffer, iv: Buffer): string {
  const flipped = Buffer.from(iv.map((b) => ~b & 0xff));
  const c = createCipheriv('aes-128-gcm', aesKey, flipped);
  const ct = Buffer.concat([c.update(JSON.stringify(response), 'utf8'), c.final()]);
  return Buffer.concat([ct, c.getAuthTag()]).toString('base64');
}

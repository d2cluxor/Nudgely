import {
  constants,
  createCipheriv,
  createDecipheriv,
  publicEncrypt,
  randomBytes,
} from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  FlowDecryptError,
  decryptFlowRequest,
  encryptFlowResponse,
  flowKeysSecret,
  generateFlowKeyPair,
  openFlowPrivateKey,
  sealFlowPrivateKey,
} from './flow-endpoint';

/** What Meta does: a fresh AES key, RSA-OAEP(SHA-256) wrapped, AES-128-GCM body with tag. */
function metaEncrypt(publicKeyPem: string, body: unknown) {
  const aesKey = randomBytes(16);
  const iv = randomBytes(16);
  const c = createCipheriv('aes-128-gcm', aesKey, iv);
  const ct = Buffer.concat([c.update(JSON.stringify(body)), c.final(), c.getAuthTag()]);
  return {
    aesKey,
    iv,
    req: {
      encrypted_flow_data: ct.toString('base64'),
      encrypted_aes_key: publicEncrypt(
        { key: publicKeyPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
        aesKey,
      ).toString('base64'),
      initial_vector: iv.toString('base64'),
    },
  };
}

describe('flow endpoint encryption', () => {
  const keys = generateFlowKeyPair();
  const secret = randomBytes(32);
  const account = '0190a8c2-0000-7000-8000-000000000001';

  it('round-trips a request and the answer Meta can read', () => {
    const sealed = sealFlowPrivateKey(secret, account, keys.privateKeyPem);
    const priv = openFlowPrivateKey(secret, account, sealed);
    const { req, aesKey, iv } = metaEncrypt(keys.publicKeyPem, { version: '3.0', action: 'ping' });
    const d = decryptFlowRequest(req, priv);
    expect(d.body).toEqual({ version: '3.0', action: 'ping' });

    const out = Buffer.from(
      encryptFlowResponse({ data: { status: 'active' } }, d.aesKey, d.iv),
      'base64',
    );
    const flipped = Buffer.from(iv.map((b) => ~b & 0xff));
    const dec = createDecipheriv('aes-128-gcm', aesKey, flipped, { authTagLength: 16 });
    dec.setAuthTag(out.subarray(out.length - 16));
    const plain = Buffer.concat([dec.update(out.subarray(0, out.length - 16)), dec.final()]);
    expect(JSON.parse(plain.toString())).toEqual({ data: { status: 'active' } });
  });

  it('refuses a sealed key used for another number, and bad payloads', () => {
    const sealed = sealFlowPrivateKey(secret, account, keys.privateKeyPem);
    expect(() => openFlowPrivateKey(secret, 'other', sealed)).toThrow(FlowDecryptError);
    const other = generateFlowKeyPair();
    const { req } = metaEncrypt(other.publicKeyPem, { action: 'ping' });
    expect(() => decryptFlowRequest(req, keys.privateKeyPem)).toThrow(FlowDecryptError);
    const ok = metaEncrypt(keys.publicKeyPem, { action: 'ping' }).req;
    const tampered = { ...ok, encrypted_flow_data: Buffer.from('x'.repeat(40)).toString('base64') };
    expect(() => decryptFlowRequest(tampered, keys.privateKeyPem)).toThrow(FlowDecryptError);
  });

  it('reads FLOW_KEYS_SECRET as hex or base64', () => {
    expect(flowKeysSecret('')).toBeNull();
    expect(flowKeysSecret('ab'.repeat(32))?.length).toBe(32);
    expect(flowKeysSecret(randomBytes(32).toString('base64'))?.length).toBe(32);
    expect(() => flowKeysSecret('short')).toThrow();
  });
});

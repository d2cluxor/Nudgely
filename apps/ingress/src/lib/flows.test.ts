import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHmac,
  publicEncrypt,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { generateFlowKeyPair, sealFlowPrivateKey } from '@nudgely/crypto';
import { handleFlowEndpoint, type FlowEndpointDeps } from './flows';

const APP_SECRET = 'app-secret-for-tests';
const secret = randomBytes(32);
const account = randomUUID();
const keys = generateFlowKeyPair();
const sealed = sealFlowPrivateKey(secret, account, keys.privateKeyPem);
const token = `nf1.${randomUUID()}.abc123`;

const definition = {
  submitLabel: 'Send',
  prefill: true,
  pages: [
    {
      title: 'Pick',
      fields: [
        {
          id: 'first_name',
          kind: 'short_text',
          label: 'First name',
          required: true,
          saveTo: 'first_name',
        },
        {
          id: 'product',
          kind: 'dropdown',
          label: 'Product',
          required: true,
          optionsFrom: 'catalog',
        },
      ],
    },
  ],
};

function deps(over: Partial<FlowEndpointDeps> = {}): FlowEndpointDeps {
  return {
    appSecrets: [APP_SECRET],
    secret,
    key: async (id) => (id === account ? { workspaceId: randomUUID(), sealed } : null),
    init: async (_id, t) =>
      t === token
        ? {
            definition,
            firstName: 'Asha',
            lastName: null,
            products: [{ id: 'sku-a', name: 'Aloe gel', price: '₹299' }],
          }
        : null,
    ...over,
  };
}

/** Encrypts and signs a request as Meta does; returns how to read our answer. */
function metaRequest(body: unknown, opts: { sign?: string; publicKey?: string } = {}) {
  const aesKey = randomBytes(16);
  const iv = randomBytes(16);
  const c = createCipheriv('aes-128-gcm', aesKey, iv);
  const data = Buffer.concat([c.update(JSON.stringify(body)), c.final(), c.getAuthTag()]);
  const raw = JSON.stringify({
    encrypted_flow_data: data.toString('base64'),
    encrypted_aes_key: publicEncrypt(
      {
        key: opts.publicKey ?? keys.publicKeyPem,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      aesKey,
    ).toString('base64'),
    initial_vector: iv.toString('base64'),
  });
  const sig = createHmac('sha256', opts.sign ?? APP_SECRET)
    .update(raw)
    .digest('hex');
  const request = new Request('https://in.example.test/flows/x', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${sig}` },
    body: raw,
  });
  const read = async (res: Response) => {
    const out = Buffer.from(await res.text(), 'base64');
    const d = createDecipheriv('aes-128-gcm', aesKey, Buffer.from(iv.map((b) => ~b & 0xff)));
    d.setAuthTag(out.subarray(out.length - 16));
    return JSON.parse(
      Buffer.concat([d.update(out.subarray(0, out.length - 16)), d.final()]).toString(),
    );
  };
  return { request, read };
}

describe('live form endpoint', () => {
  it('answers the health check', async () => {
    const { request, read } = metaRequest({ version: '3.0', action: 'ping' });
    const res = await handleFlowEndpoint(request, account, deps());
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain');
    expect(await read(res)).toEqual({ data: { status: 'active' } });
  });

  it('opens a live form with the name and catalog products', async () => {
    const { request, read } = metaRequest({ version: '3.0', action: 'INIT', flow_token: token });
    const res = await handleFlowEndpoint(request, account, deps());
    expect(await read(res)).toEqual({
      screen: 'PAGE_A',
      data: {
        prefill_first_name: 'Asha',
        product_options: [{ id: 'sku-a', title: 'Aloe gel · ₹299' }],
      },
    });
  });

  it('acknowledges error reports and refuses unknown tokens', async () => {
    const e = metaRequest({
      version: '3.0',
      action: 'data_exchange',
      flow_token: token,
      data: { error: 'boom' },
    });
    expect(await e.read(await handleFlowEndpoint(e.request, account, deps()))).toEqual({
      data: { acknowledged: true },
    });
    const u = metaRequest({
      version: '3.0',
      action: 'INIT',
      flow_token: `nf1.${randomUUID()}.zzz`,
    });
    expect((await handleFlowEndpoint(u.request, account, deps())).status).toBe(427);
  });

  it('rejects bad signatures, unknown numbers and the wrong key', async () => {
    const bad = metaRequest({ action: 'ping' }, { sign: 'wrong' });
    expect((await handleFlowEndpoint(bad.request, account, deps())).status).toBe(432);
    const other = metaRequest({ action: 'ping' });
    expect((await handleFlowEndpoint(other.request, randomUUID(), deps())).status).toBe(421);
    const wrongKey = metaRequest(
      { action: 'ping' },
      { publicKey: generateFlowKeyPair().publicKeyPem },
    );
    expect((await handleFlowEndpoint(wrongKey.request, account, deps())).status).toBe(421);
    const noSecret = metaRequest({ action: 'ping' });
    expect(
      (await handleFlowEndpoint(noSecret.request, account, deps({ secret: null }))).status,
    ).toBe(421);
    expect((await handleFlowEndpoint(metaRequest({}).request, 'nope', deps())).status).toBe(404);
  });
});

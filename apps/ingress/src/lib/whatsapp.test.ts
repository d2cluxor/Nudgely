import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { InboundEvent } from './ingest';
import { handleWhatsAppVerify, handleWhatsAppWebhook } from './whatsapp';

const secret = 'meta-app-secret';
const body = JSON.stringify({
  object: 'whatsapp_business_account',
  entry: [
    {
      id: '1022',
      changes: [
        {
          field: 'messages',
          value: {
            metadata: { phone_number_id: '1065' },
            statuses: [{ id: 'wamid.1', status: 'read', timestamp: '1766300000' }],
            messages: [{ id: 'wamid.2', from: '919876543210', type: 'text', text: { body: 'hi' } }],
          },
        },
      ],
    },
  ],
});
const sign = (b: string, s = secret) => `sha256=${createHmac('sha256', s).update(b).digest('hex')}`;
const post = (b: string, sig?: string) =>
  new Request('https://go.example/webhooks/whatsapp', {
    method: 'POST',
    body: b,
    headers: sig ? { 'x-hub-signature-256': sig } : {},
  });

describe('WhatsApp webhook endpoint', () => {
  it('answers Meta’s subscription check only with the right token', async () => {
    const ok = handleWhatsAppVerify(
      new Request(
        'https://go.example/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=tok123&hub.challenge=1158201444',
      ),
      'tok123',
    );
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('1158201444');
    expect(
      handleWhatsAppVerify(
        new Request(
          'https://go.example/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1',
        ),
        'tok123',
      ).status,
    ).toBe(403);
    expect(
      handleWhatsAppVerify(
        new Request(
          'https://go.example/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=&hub.challenge=1',
        ),
        '',
      ).status,
    ).toBe(403);
  });

  it('rejects missing or wrong signatures without storing anything', async () => {
    const stored: InboundEvent[] = [];
    const deps = {
      appSecrets: [secret],
      verifyToken: 't',
      ingest: async (e: InboundEvent) => (stored.push(e), 'accepted' as const),
    };
    expect((await handleWhatsAppWebhook(post(body), deps)).status).toBe(401);
    expect((await handleWhatsAppWebhook(post(body, sign(body, 'other')), deps)).status).toBe(401);
    expect((await handleWhatsAppWebhook(post(body + ' ', sign(body)), deps)).status).toBe(401);
    expect(stored).toHaveLength(0);
  });

  it('stores one event per message and status, also with the previous secret during rotation', async () => {
    const stored: InboundEvent[] = [];
    const deps = {
      appSecrets: ['new-secret', secret],
      verifyToken: 't',
      ingest: async (e: InboundEvent) => (stored.push(e), 'accepted' as const),
    };
    const res = await handleWhatsAppWebhook(post(body, sign(body)), deps);
    expect(res.status).toBe(200);
    expect(stored.map((e) => [e.provider, e.externalAccountId, e.topic, e.dedupeKey])).toEqual([
      ['meta_whatsapp', '1065', 'messages', 'msg:wamid.2'],
      ['meta_whatsapp', '1065', 'statuses', 'status:wamid.1:read'],
    ]);
  });

  it('asks Meta to retry when the database is down', async () => {
    const deps = {
      appSecrets: [secret],
      verifyToken: 't',
      ingest: async () => {
        throw new Error('db down');
      },
    };
    expect((await handleWhatsAppWebhook(post(body, sign(body)), deps)).status).toBe(503);
  });
});

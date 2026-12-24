import { describe, expect, it } from 'vitest';
import { ProviderError } from '@nudgely/core/ports';
import { SandboxWhatsAppProvider, whatsAppProviderFor } from './index';

const ctx = {
  workspaceId: 'w',
  channelAccountId: 'a',
  requestId: 'r',
  credentials: { use: () => Promise.reject(new Error('none')) },
};

describe('sandbox WhatsApp', () => {
  it('approves templates and accepts sends', async () => {
    const p = new SandboxWhatsAppProvider();
    expect(
      (
        await p.submitTemplate(ctx, {
          name: 'diwali',
          language: 'en',
          category: 'marketing',
          components: [],
        })
      ).status,
    ).toBe('APPROVED');
    const r = await p.sendTemplate(ctx, {
      to: '+919876543210',
      templateName: 'diwali',
      language: 'en',
      components: [],
      clientReference: 'm1',
    });
    expect(r.providerMessageId).toMatch(/^sbx\./);
    const receipts = p.receiptsFor(r.providerMessageId, r.acceptedAt);
    expect(receipts[0]!.status).toBe('delivered');
  });

  it('fails known-bad recipients without retry', async () => {
    const p = new SandboxWhatsAppProvider();
    const err = await p
      .sendTemplate(ctx, {
        to: '+919800000000',
        templateName: 'x',
        language: 'en',
        components: [],
        clientReference: 'm',
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).toMatchObject({ kind: 'invalid_recipient', retryable: false });
  });

  it('sends text and interactive session messages, not media', async () => {
    const p = new SandboxWhatsAppProvider();
    const r = await p.sendSessionMessage(ctx, {
      to: '+919876543210',
      body: { type: 'text', payload: { body: 'Thanks!' } },
      clientReference: 'm2',
    });
    expect(r.providerMessageId).toMatch(/^sbx\./);
    const list = await p.sendSessionMessage(ctx, {
      to: '+919876543210',
      body: {
        type: 'interactive',
        payload: {
          type: 'list',
          body: { text: 'Pick' },
          action: { button: 'Options', sections: [] },
        },
      },
      clientReference: 'm4',
    });
    expect(list.providerMessageId).toMatch(/^sbx\./);
    await expect(
      p.sendSessionMessage(ctx, {
        to: '+919876543210',
        body: { type: 'interactive', payload: { type: 'flow' } },
        clientReference: 'm5',
      }),
    ).rejects.toBeInstanceOf(ProviderError);
    await expect(
      p.sendSessionMessage(ctx, {
        to: '+919876543210',
        body: { type: 'image', payload: {} },
        clientReference: 'm3',
      }),
    ).rejects.toBeInstanceOf(ProviderError);
  });

  it('picks the Meta adapter for meta_cloud and refuses unknown providers', () => {
    expect(whatsAppProviderFor('meta_cloud').id).toBe('meta_cloud');
    expect(() => whatsAppProviderFor('bsp_unknown')).toThrow(ProviderError);
  });
});

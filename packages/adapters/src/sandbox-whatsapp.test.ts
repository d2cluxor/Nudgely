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
        body: { type: 'interactive', payload: { type: 'location_request_message' } },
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

describe('sandbox forms', () => {
  it('creates, publishes and sends a form on the test number', async () => {
    const p = new SandboxWhatsAppProvider();
    const sctx = {
      workspaceId: 'ws',
      channelAccountId: 'a',
      requestId: 'r',
      credentials: { use: async <T>(f: (b: Buffer) => Promise<T>) => f(Buffer.from('')) },
    };
    const bad = await p.createFlow(sctx, {
      name: 'X',
      categories: ['OTHER'],
      flowJson: '{"screens":[]}',
    });
    expect(bad.validationErrors[0]!.message).toContain('version');
    await expect(p.publishFlow(sctx, bad.flowId)).rejects.toBeInstanceOf(ProviderError);
    const fixed = await p.updateFlowJson(
      sctx,
      bad.flowId,
      '{"version":"7.3","screens":[{"id":"PAGE_A"}]}',
    );
    expect(fixed.validationErrors).toEqual([]);
    await p.publishFlow(sctx, bad.flowId);
    expect((await p.getFlow(sctx, bad.flowId)).status).toBe('published');
    await expect(p.updateFlowJson(sctx, bad.flowId, '{}')).rejects.toBeInstanceOf(ProviderError);
    const sent = await p.sendSessionMessage(sctx, {
      to: '+919876543210',
      body: { type: 'interactive', payload: { type: 'flow' } },
      clientReference: 'f1',
    });
    expect(sent.providerMessageId).toMatch(/^sbx\./);
  });
});

describe('sandbox WhatsApp calling', () => {
  it('accepts settings and call actions, never grants permission itself', async () => {
    const p = new SandboxWhatsAppProvider();
    expect(await p.getCallingSettings(ctx)).toBeNull();
    await p.updateCallingSettings(ctx, { calling: { status: 'ENABLED' } });
    expect(await p.getCallingSettings(ctx)).toEqual({ status: 'ENABLED' });
    expect(await p.getCallPermission(ctx, '+919876543210')).toEqual({
      status: 'no_permission',
      expiresAt: null,
      canRequest: true,
      canCall: false,
      requestLimitResetsAt: null,
      callLimitResetsAt: null,
    });
    expect((await p.getCallPermission(ctx, '+919800000000')).canRequest).toBe(false);
    await p.callAction(ctx, { callId: 'sbxcall.1', action: 'accept', sdp: 'v=0' });
    await p.callAction(ctx, { callId: 'sbxcall.1', action: 'terminate' });
    await expect(
      p.callAction(ctx, { callId: 'sbxcall.1', action: 'accept' }),
    ).rejects.toBeInstanceOf(ProviderError);
  });

  it('starts calls, failing the unreachable test numbers', async () => {
    const p = new SandboxWhatsAppProvider();
    expect((await p.startCall(ctx, { to: '+919876543210', sdp: 'v=0' })).callId).toMatch(
      /^sbxcall\./,
    );
    await expect(p.startCall(ctx, { to: '+919800000000', sdp: 'v=0' })).rejects.toMatchObject({
      kind: 'invalid_recipient',
      providerCode: '138001',
    });
  });

  it('sends call permission requests and call buttons', async () => {
    const p = new SandboxWhatsAppProvider();
    for (const type of ['call_permission_request', 'voice_call'])
      expect(
        (
          await p.sendSessionMessage(ctx, {
            to: '+919876543210',
            body: { type: 'interactive', payload: { type } },
            clientReference: type,
          })
        ).providerMessageId,
      ).toMatch(/^sbx\./);
  });
});

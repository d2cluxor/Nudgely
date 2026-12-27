import { describe, expect, it } from 'vitest';
import { sessionMediaBody, toMetaInteractive } from '@nudgely/core';
import { ProviderError, type AdapterContext } from '@nudgely/core/ports';
import { MetaCloudWhatsAppProvider } from './meta-whatsapp';
import { SandboxWhatsAppProvider } from './sandbox-whatsapp';

function fakeFetch() {
  const bodies: unknown[] = [];
  const fn = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ messages: [{ id: `wamid.${bodies.length}` }] }), {
      status: 200,
    });
  }) as unknown as typeof fetch;
  return { fn, bodies };
}

const ctx: AdapterContext = {
  workspaceId: 'ws',
  channelAccountId: 'acc',
  requestId: 'req',
  account: { wabaId: '102290129340398', phoneNumberId: '106540352242922' },
  credentials: { use: (f) => f(Buffer.from('EAAG-test-token')) },
};

describe('Meta session messages: videos, stickers and buttons', () => {
  it('sends a video with a caption and a sticker without one', async () => {
    const f = fakeFetch();
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn, graphVersion: 'v23.0' });
    await meta.sendSessionMessage(ctx, {
      to: '+919876543210',
      body: sessionMediaBody('video', { id: '111' }, { caption: 'How to use it' }),
      clientReference: 'm1',
    });
    await meta.sendSessionMessage(ctx, {
      to: '+919876543210',
      body: sessionMediaBody('sticker', { link: 'https://cdn.test/s.webp' }),
      clientReference: 'm2',
    });
    expect(f.bodies[0]).toMatchObject({
      messaging_product: 'whatsapp',
      to: '919876543210',
      type: 'video',
      video: { id: '111', caption: 'How to use it' },
      biz_opaque_callback_data: 'm1',
    });
    expect(f.bodies[1]).toMatchObject({
      type: 'sticker',
      sticker: { link: 'https://cdn.test/s.webp' },
    });
    expect((f.bodies[1] as { sticker: object }).sticker).not.toHaveProperty('caption');
  });

  it('sends reply buttons with a video header, and a list', async () => {
    const f = fakeFetch();
    const meta = new MetaCloudWhatsAppProvider({ fetch: f.fn, graphVersion: 'v23.0' });
    const buttons = toMetaInteractive({
      kind: 'buttons',
      body: 'Did your order arrive?',
      footer: 'Tap one',
      buttons: [
        { id: 'j1.0123456789.ask.yes.ab12', title: 'Yes' },
        { id: 'j1.0123456789.ask.no.cd34', title: 'No' },
      ],
      headerMedia: { kind: 'video', mediaId: '222' },
    });
    await meta.sendSessionMessage(ctx, {
      to: '+919876543210',
      body: { type: 'interactive', payload: buttons },
      clientReference: 'm3',
    });
    expect(f.bodies[0]).toMatchObject({
      type: 'interactive',
      interactive: {
        type: 'button',
        header: { type: 'video', video: { id: '222' } },
        body: { text: 'Did your order arrive?' },
        footer: { text: 'Tap one' },
        action: {
          buttons: [
            { type: 'reply', reply: { id: 'j1.0123456789.ask.yes.ab12', title: 'Yes' } },
            { type: 'reply', reply: { id: 'j1.0123456789.ask.no.cd34', title: 'No' } },
          ],
        },
      },
    });
    const list = toMetaInteractive({
      kind: 'list',
      body: 'What do you need?',
      button: 'Choose',
      sections: [{ rows: [{ id: 'r1', title: 'Track my order', description: 'Where is it now' }] }],
    });
    await meta.sendSessionMessage(ctx, {
      to: '+919876543210',
      body: { type: 'interactive', payload: list },
      clientReference: 'm4',
    });
    expect(f.bodies[1]).toMatchObject({
      interactive: {
        type: 'list',
        action: {
          button: 'Choose',
          sections: [
            { rows: [{ id: 'r1', title: 'Track my order', description: 'Where is it now' }] },
          ],
        },
      },
    });
  });
});

describe('sandbox session messages', () => {
  const sbx = new SandboxWhatsAppProvider();
  const send = (type: 'video' | 'sticker' | 'image', payload: unknown) =>
    sbx.sendSessionMessage(ctx, {
      to: '+919876543210',
      body: { type, payload },
      clientReference: 'x',
    });

  it('accepts videos and stickers by media id, and photos by https link', async () => {
    const { mediaId } = await sbx.uploadMedia(ctx, {
      bytes: new Uint8Array([1]),
      mime: 'video/mp4',
    });
    await expect(send('video', { id: mediaId, caption: 'Hi' })).resolves.toMatchObject({
      providerMessageId: expect.stringMatching(/^sbx\./),
    });
    await expect(send('sticker', { id: mediaId })).resolves.toBeTruthy();
    await expect(send('image', { link: 'https://cdn.test/a.jpg' })).resolves.toBeTruthy();
  });

  it('refuses a sticker by link or with a caption, and unknown media ids', async () => {
    await expect(send('sticker', { link: 'https://cdn.test/s.webp' })).rejects.toBeInstanceOf(
      ProviderError,
    );
    await expect(send('sticker', { id: 'sbx-media.1', caption: 'x' })).rejects.toMatchObject({
      providerCode: 'sticker_caption',
    });
    await expect(send('video', { id: 'nudgely-media:abc' })).rejects.toMatchObject({
      providerCode: 'media_id',
    });
  });
});

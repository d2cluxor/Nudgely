import { describe, expect, it } from 'vitest';
import {
  chatMenuSettings,
  DEFAULT_CHAT_MENU,
  isMenuTrigger,
  menuItemForPayload,
  menuMessage,
  orderStatusText,
  validateChatMenu,
} from './chat-menu';
import {
  interactivePreview,
  parseInteractive,
  toMetaInteractive,
  validateInteractive,
  type InteractiveMessage,
} from './interactive';

describe('interactive messages', () => {
  const buttons: InteractiveMessage = {
    kind: 'buttons',
    body: 'Confirm your COD order?',
    buttons: [
      { id: 'yes', title: 'Yes, confirm' },
      { id: 'no', title: 'Cancel order' },
    ],
  };

  it('validates the limits', () => {
    expect(validateInteractive(buttons)).toEqual([]);
    expect(
      validateInteractive({
        ...buttons,
        buttons: [...buttons.buttons, { id: 'a', title: 'A' }, { id: 'b', title: 'B' }],
      }),
    ).toContain('Use 1 to 3 buttons.');
    expect(
      validateInteractive({
        ...buttons,
        buttons: [{ id: 'x', title: 'This title is far too long' }],
      }).join(),
    ).toMatch(/over 20/);
    expect(
      validateInteractive({
        kind: 'cta_url',
        body: 'Pay',
        displayText: 'Pay now',
        url: 'http://x',
      }),
    ).toContain('The link must start with https://');
    const rows = Array.from({ length: 11 }, (_, i) => ({ id: `r${i}`, title: `Row ${i}` }));
    expect(
      validateInteractive({ kind: 'list', body: 'Pick', button: 'Options', sections: [{ rows }] }),
    ).toContain('A list can have at most 10 options.');
  });

  it('builds the Meta payload', () => {
    expect(toMetaInteractive(buttons)).toEqual({
      type: 'button',
      body: { text: 'Confirm your COD order?' },
      action: {
        buttons: [
          { type: 'reply', reply: { id: 'yes', title: 'Yes, confirm' } },
          { type: 'reply', reply: { id: 'no', title: 'Cancel order' } },
        ],
      },
    });
    expect(
      toMetaInteractive({
        kind: 'cta_url',
        body: 'Track',
        displayText: 'Track order',
        url: 'https://t.example/1',
      }),
    ).toMatchObject({
      type: 'cta_url',
      action: {
        name: 'cta_url',
        parameters: { display_text: 'Track order', url: 'https://t.example/1' },
      },
    });
  });

  it('round-trips through storage and previews as text', () => {
    expect(parseInteractive(JSON.parse(JSON.stringify(buttons)))).toEqual(buttons);
    expect(interactivePreview(buttons)).toBe(
      'Confirm your COD order?\n[Yes, confirm] [Cancel order]',
    );
    expect(parseInteractive({ kind: 'nope' })).toBeNull();
  });

  it('builds call permission requests and call buttons', () => {
    const cpr: InteractiveMessage = {
      kind: 'call_permission_request',
      body: 'May we call you about order #1042?',
    };
    expect(validateInteractive(cpr)).toEqual([]);
    expect(validateInteractive({ kind: 'call_permission_request', body: '' })).toEqual([]);
    expect(toMetaInteractive(cpr)).toEqual({
      type: 'call_permission_request',
      action: { name: 'call_permission_request' },
      body: { text: 'May we call you about order #1042?' },
    });
    expect(toMetaInteractive({ kind: 'call_permission_request', body: ' ' })).toEqual({
      type: 'call_permission_request',
      action: { name: 'call_permission_request' },
    });
    expect(interactivePreview(cpr)).toBe(
      '📞 Call permission request\nMay we call you about order #1042?\n[Allow calls]',
    );

    const call: InteractiveMessage = {
      kind: 'voice_call',
      body: 'Call us on WhatsApp for faster help.',
      buttonText: 'Call now',
      ttlMinutes: 1440,
      payload: 'order-1042',
    };
    expect(validateInteractive(call)).toEqual([]);
    expect(toMetaInteractive(call)).toEqual({
      type: 'voice_call',
      body: { text: 'Call us on WhatsApp for faster help.' },
      action: {
        name: 'voice_call',
        parameters: { display_text: 'Call now', ttl_minutes: 1440, payload: 'order-1042' },
      },
    });
    expect(interactivePreview(call)).toBe('Call us on WhatsApp for faster help.\n[📞 Call now]');
    expect(
      validateInteractive({
        ...call,
        body: '',
        buttonText: 'A much too long button',
        ttlMinutes: 0,
      }),
    ).toEqual([
      'The message text is empty.',
      'The call button text must be 1–20 characters.',
      'The call button can work for 1 to 43200 minutes (30 days).',
    ]);
    expect(
      validateInteractive({ kind: 'call_permission_request', body: 'x'.repeat(1025) }),
    ).toEqual(['Keep the message under 1024 characters.']);
    for (const m of [cpr, call, { kind: 'voice_call' as const, body: 'Hi', buttonText: 'Call' }])
      expect(parseInteractive(JSON.parse(JSON.stringify(m)))).toEqual(m);
  });
});

describe('chat menu', () => {
  const on = chatMenuSettings({ enabled: true });

  it('opens on trigger words only when switched on', () => {
    expect(isMenuTrigger('Hi!', on)).toBe(true);
    expect(isMenuTrigger('  MENU ', on)).toBe(true);
    expect(isMenuTrigger('hi where is my order', on)).toBe(false);
    expect(isMenuTrigger('hi', chatMenuSettings({}))).toBe(false);
    expect(chatMenuSettings({ enabled: true, triggers: ['STOP', 'Options'] }).triggers).toEqual([
      'options',
    ]);
  });

  it('builds a valid list and maps the choice back', () => {
    const m = menuMessage(on, 'Asha Organics');
    expect(validateInteractive(m)).toEqual([]);
    expect(m.kind === 'list' && m.sections[0]!.rows.map((r) => r.id)).toEqual([
      'menu:track',
      'menu:returns',
      'menu:human',
    ]);
    expect(menuItemForPayload('menu:returns', on)?.action).toBe('returns');
    expect(menuItemForPayload('confirm', on)).toBeNull();
  });

  it('normalises and validates edits', () => {
    const s = chatMenuSettings({
      items: [
        { id: 'shop', title: 'Shop now', action: 'reply' },
        { title: '', action: 'human' },
        { title: 'x', action: 'bad' },
      ],
    });
    expect(s.items).toHaveLength(1);
    expect(validateChatMenu(s)).toContain('“Shop now” sends a fixed reply: write it.');
    expect(validateChatMenu(DEFAULT_CHAT_MENU)).toEqual([]);
  });

  it('answers track my order', () => {
    expect(orderStatusText(null, on)).toBe(on.noOrderText);
    expect(
      orderStatusText(
        {
          name: '#1042',
          status: 'shipped',
          trackingUrl: 'https://track.example/1',
          carrier: 'Delhivery',
        },
        on,
      ),
    ).toBe(
      'Your order #1042: shipped.\nTrack it with Delhivery: https://track.example/1\nReply “menu” for more options.',
    );
  });
});

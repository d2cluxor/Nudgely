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

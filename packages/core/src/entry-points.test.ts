import { describe, expect, it } from 'vitest';
import {
  isExplicitOptIn,
  parseEntryRef,
  prefillText,
  suggestCode,
  validateEntryPoint,
  validateWidget,
  waMeLink,
  widgetSnippet,
} from './entry-points';

describe('entry points', () => {
  it('reads the reference at the end of a message, in any case and spacing', () => {
    expect(parseEntryRef('Hi! Send me offers (ref: IG)')).toBe('IG');
    expect(parseEntryRef('hi (Ref - box2) thanks')).toBe('BOX2');
    expect(parseEntryRef('(ref:qr1)')).toBe('QR1');
    expect(parseEntryRef('my order ref 1234')).toBeNull();
    expect(parseEntryRef('(ref: A)')).toBeNull();
    expect(parseEntryRef(null)).toBeNull();
  });

  it('builds wa.me links with the reference', () => {
    const text = prefillText(' Hi Kesar! Send me offers ', 'IG');
    expect(text).toBe('Hi Kesar! Send me offers (ref: IG)');
    expect(waMeLink('+91 98765 43210', text)).toBe(
      'https://wa.me/919876543210?text=Hi%20Kesar!%20Send%20me%20offers%20(ref%3A%20IG)',
    );
    expect(
      parseEntryRef(decodeURIComponent(waMeLink('+919876543210', text).split('text=')[1]!)),
    ).toBe('IG');
  });

  it('suggests short unique codes from names', () => {
    expect(suggestCode('Instagram bio')).toBe('INSBIO');
    expect(suggestCode('Box insert', ['BOXINS'])).toBe('BOXINS2');
    expect(suggestCode('Diwali')).toBe('DIWALI');
    expect(suggestCode('!!')).toBe('LINK');
  });

  it('only counts a message as an opt-in when it asks for offers and does not refuse them', () => {
    expect(isExplicitOptIn('Hi! Please send me offers and updates on WhatsApp. (ref: IG)')).toBe(
      true,
    );
    expect(isExplicitOptIn('Notify me about the next sale')).toBe(true);
    expect(isExplicitOptIn('I have a question about my order')).toBe(false);
    expect(isExplicitOptIn("Please don't send me offers")).toBe(false);
    expect(isExplicitOptIn('unsubscribe')).toBe(false);
    expect(isExplicitOptIn('')).toBe(false);
  });

  it('validates the form, and requires subscribing links to say what people sign up for', () => {
    const base = {
      name: 'Instagram bio',
      code: 'ig',
      kind: 'link',
      message: 'Hi! Send me offers',
      subscribes: 'on',
      tag: 'Insta Gram',
    };
    expect(validateEntryPoint(base)).toEqual({
      ok: true,
      value: {
        name: 'Instagram bio',
        code: 'IG',
        kind: 'link',
        message: 'Hi! Send me offers',
        subscribes: true,
        tag: 'insta-gram',
      },
    });
    expect(validateEntryPoint({ ...base, message: 'Hi there' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/say what they sign up for/),
    });
    expect(validateEntryPoint({ ...base, message: 'Hi there', subscribes: false }).ok).toBe(true);
    expect(validateEntryPoint({ ...base, code: 'I' }).ok).toBe(false);
    expect(validateEntryPoint({ ...base, message: 'Hi offers (ref: X1)' })).toMatchObject({
      ok: false,
      error: expect.stringMatching(/added for you/),
    });
    expect(validateEntryPoint({ ...base, name: '' }).ok).toBe(false);
    expect(validateEntryPoint({ ...base, kind: 'smoke-signal' })).toMatchObject({
      ok: true,
      value: { kind: 'link' },
    });
  });

  it('validates the website button and makes the embed snippet', () => {
    const id = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
    expect(validateWidget({ enabled: 'on' })).toMatchObject({ ok: false });
    const ok = validateWidget({
      enabled: 'on',
      entryPointId: id,
      color: '#ABCDEF',
      popupDelaySeconds: '500',
      position: 'top',
    });
    expect(ok).toMatchObject({
      ok: true,
      value: {
        color: '#abcdef',
        popupDelaySeconds: 120,
        position: 'right',
        buttonLabel: 'Chat with us',
      },
    });
    expect(validateWidget({ entryPointId: id, popupEnabled: 'on', popupTitle: '' }).ok).toBe(false);
    expect(validateWidget({ color: 'red' })).toMatchObject({
      ok: true,
      value: { color: '#1f9d55', enabled: false },
    });
    expect(widgetSnippet('https://go.example.com/', 'a'.repeat(24))).toBe(
      `<script src="https://go.example.com/widget/${'a'.repeat(24)}.js" async></script>`,
    );
  });
});

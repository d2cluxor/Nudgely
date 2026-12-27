import { describe, expect, it } from 'vitest';
import {
  ChatExportError,
  chatTitleFromFileName,
  guessParties,
  mediaKindForFile,
  parseChatExport,
  phoneFromLabel,
} from './chat-export';

const LRM = '\u200E';
const NNBSP = '\u202F';
const ist = (y: number, mo: number, d: number, h: number, mi: number, s = 0) =>
  new Date(Date.UTC(y, mo - 1, d, h, mi, s) - 330 * 60_000);

describe('parseChatExport', () => {
  it('reads an Android 12-hour export (dd/mm/yy, narrow space before pm)', () => {
    const text = [
      `12/03/24, 9:40${NNBSP}pm - Messages and calls are end-to-end encrypted. No one outside of this chat, not even WhatsApp, can read or listen to them. Tap to learn more.`,
      `12/03/24, 9:41${NNBSP}pm - Asha Rao: Hi, is the blue kurta in stock?`,
      `12/03/24, 9:43${NNBSP}pm - Brand Store: Yes! Size?`,
      `13/03/24, 10:05${NNBSP}am - Asha Rao: M please`,
      'and can you deliver to Pune',
      `13/03/24, 12:15${NNBSP}am - Brand Store: <Media omitted>`,
    ].join('\n');
    const p = parseChatExport(text);
    expect(p.platform).toBe('android');
    expect(p.dateOrder).toBe('dmy');
    expect(p.authors).toEqual(['Asha Rao', 'Brand Store']);
    expect(p.messages).toHaveLength(5);
    expect(p.messages[0]).toMatchObject({ system: true, author: null });
    expect(p.messages[1]).toMatchObject({
      author: 'Asha Rao',
      text: 'Hi, is the blue kurta in stock?',
      at: ist(2024, 3, 12, 21, 41),
    });
    expect(p.messages[3]!.text).toBe('M please\nand can you deliver to Pune');
    expect(p.messages[3]!.at).toEqual(ist(2024, 3, 13, 10, 5));
    expect(p.messages[4]).toMatchObject({
      media: { kind: 'other', filename: null },
      text: '',
      at: ist(2024, 3, 13, 0, 15),
    });
  });

  it('reads an Android 24-hour export with 4-digit years and attached files', () => {
    const text = [
      '05/11/2023, 18:02 - +91 98765 43210: Namaste',
      '05/11/2023, 18:03 - Brand: IMG-20231105-WA0004.jpg (file attached)',
      'Here is the size chart',
      '05/11/2023, 18:05 - +91 98765 43210: This message was deleted',
    ].join('\r\n');
    const p = parseChatExport(text);
    expect(p.messages[0]!.at).toEqual(ist(2023, 11, 5, 18, 2));
    expect(p.messages[1]).toMatchObject({
      media: { kind: 'image', filename: 'IMG-20231105-WA0004.jpg' },
      text: 'Here is the size chart',
    });
    expect(p.messages[2]).toMatchObject({ deleted: true });
    expect(guessParties(p.authors, null)).toEqual({
      business: 'Brand',
      customer: '+91 98765 43210',
    });
  });

  it('reads an iPhone export with U+200E marks, seconds and omitted media', () => {
    const text = [
      `${LRM}[02/01/25, 11:15:32 AM] Asha Rao: ${LRM}Messages and calls are end-to-end encrypted. No one outside of this chat, not even WhatsApp, can read or listen to them.`,
      '[02/01/25, 11:16:01 AM] Asha Rao: Order #1042 not delivered yet',
      `[02/01/25, 11:20:45 AM] Kurta Co: ${LRM}image omitted`,
      `${LRM}[02/01/25, 11:21:00 AM] Kurta Co: ${LRM}<attached: 00000012-PHOTO-2025-01-02-11-21-00.jpg>`,
      '[02/01/25, 12:01:09 PM] Asha Rao: Thanks',
    ].join('\n');
    const p = parseChatExport(text);
    expect(p.platform).toBe('ios');
    expect(p.authors).toEqual(['Asha Rao', 'Kurta Co']);
    expect(p.messages[0]!.system).toBe(true);
    expect(p.messages[2]!.media).toEqual({ kind: 'image', filename: null });
    expect(p.messages[3]!.media).toEqual({
      kind: 'image',
      filename: '00000012-PHOTO-2025-01-02-11-21-00.jpg',
    });
    expect(p.messages[4]!.at).toEqual(ist(2025, 1, 2, 12, 1, 9));
    expect(guessParties(p.authors, 'Asha Rao')).toEqual({
      business: 'Kurta Co',
      customer: 'Asha Rao',
    });
  });

  it('switches to month-first only when the file cannot be day-first', () => {
    const p = parseChatExport(
      ['3/14/24, 8:00 AM - A: one', '3/15/24, 8:00 AM - B: two'].join('\n'),
    );
    expect(p.dateOrder).toBe('mdy');
    expect(p.messages[0]!.at).toEqual(ist(2024, 3, 14, 8, 0));
  });

  it('handles dotted dates, 12 am / 12 pm and a custom offset', () => {
    const p = parseChatExport(
      ['01.02.24, 12:30 am - A: midnight', '01.02.24, 12:30 pm - A: noon'].join('\n'),
      { utcOffsetMinutes: 0 },
    );
    expect(p.messages[0]!.at.toISOString()).toBe('2024-02-01T00:30:00.000Z');
    expect(p.messages[1]!.at.toISOString()).toBe('2024-02-01T12:30:00.000Z');
  });

  it('counts junk before the first message and rejects files that are not exports', () => {
    expect(parseChatExport('hello\n12/03/24, 9:41 pm - A: x').skippedLines).toBe(1);
    expect(() => parseChatExport('name,phone\nAsha,98765')).toThrow(ChatExportError);
  });

  it('stops at the message cap', () => {
    const lines = Array.from({ length: 5 }, (_, i) => `12/03/24, 9:4${i} pm - A: m${i}`).join('\n');
    expect(() => parseChatExport(lines, { maxMessages: 3 })).toThrow(/more than 3/);
  });
});

describe('helpers', () => {
  it('chat titles, phone labels and media kinds', () => {
    expect(chatTitleFromFileName('WhatsApp Chat with Asha Rao.txt')).toBe('Asha Rao');
    expect(chatTitleFromFileName('WhatsApp Chat - +91 98765 43210.zip')).toBe('+91 98765 43210');
    expect(chatTitleFromFileName('_chat.txt')).toBeNull();
    expect(phoneFromLabel('+91 98765 43210')).toBe('+919876543210');
    expect(phoneFromLabel('Asha')).toBeNull();
    expect(mediaKindForFile('PTT-20240101-WA0001.opus')).toBe('audio');
    expect(mediaKindForFile('STK-20240101-WA0001.webp')).toBe('sticker');
    expect(mediaKindForFile('VID-20240101-WA0001.mp4')).toBe('video');
    expect(mediaKindForFile('invoice.pdf')).toBe('document');
  });

  it('leaves group chats and unclear chats for the brand to choose', () => {
    expect(guessParties(['A', 'B', 'C'], null).business).toBeNull();
    expect(guessParties(['A', 'B'], null)).toEqual({ business: null, customer: null });
  });
});

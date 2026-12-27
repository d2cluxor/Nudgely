import { describe, expect, it } from 'vitest';
import {
  MD_LINK_REL,
  cleanReleaseNote,
  parsePublishAt,
  parseReleaseMarkdown,
  releaseMarkdownToHtml,
  releaseNoteEmail,
  releaseNotePushPayload,
  safeHref,
} from './release-notes';

describe('release note markdown', () => {
  it('renders headings, lists, bold, code, links and paragraphs', () => {
    const html = releaseMarkdownToHtml(
      [
        '# Faster inbox',
        'Replies now load **twice as fast**.',
        'Second line of the same paragraph.',
        '',
        '- One',
        '* Two with `code`',
        '1. First',
        '2. Second',
        '',
        'Read [the guide](https://docs.example.test/inbox).',
      ].join('\n'),
    );
    expect(html).toBe(
      [
        '<h2>Faster inbox</h2>',
        '<p>Replies now load <strong>twice as fast</strong>. Second line of the same paragraph.</p>',
        '<ul><li>One</li><li>Two with <code>code</code></li></ul>',
        '<ol><li>First</li><li>Second</li></ol>',
        `<p>Read <a href="https://docs.example.test/inbox" rel="${MD_LINK_REL}" target="_blank">the guide</a>.</p>`,
      ].join('\n'),
    );
  });

  it('never passes HTML through', () => {
    const html = releaseMarkdownToHtml(
      '<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n**<b>bold</b>** `<i>`\n\n# <iframe>',
    );
    expect(html).not.toMatch(/<script|<img|<iframe|<b>|<i>/);
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('drops dangerous links and keeps their text', () => {
    for (const bad of [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      'data:text/html,<b>x</b>',
      'vbscript:x',
      '//evil.test/x',
      'java\tscript:alert(1)',
      'https://x.test/"onmouseover="alert(1)',
    ]) {
      expect(safeHref(bad)).toBeNull();
    }
    const html = releaseMarkdownToHtml('[click](javascript:alert(1)) and [ok](/w/x/settings)');
    expect(html).not.toContain('javascript');
    expect(html).toContain('click and ');
    expect(html).toContain(`<a href="/w/x/settings" rel="${MD_LINK_REL}" target="_blank">ok</a>`);
  });

  it('escapes quotes in link targets and text', () => {
    const blocks = parseReleaseMarkdown('[a "b"](https://x.test/?q=1&r=2)');
    expect(blocks[0]).toMatchObject({
      t: 'p',
      c: [{ t: 'link', href: 'https://x.test/?q=1&r=2' }],
    });
    expect(releaseMarkdownToHtml('[a "b"](https://x.test/?q=1&r=2)')).toContain(
      'href="https://x.test/?q=1&amp;r=2" rel="noopener noreferrer nofollow" target="_blank">a &quot;b&quot;</a>',
    );
  });

  it('every link carries rel=noopener', () => {
    const links = parseReleaseMarkdown('[a](https://a.test) [b](mailto:hi@x.test)')
      .flatMap((b) => (b.t === 'p' ? b.c : []))
      .filter((x) => x.t === 'link');
    expect(links).toHaveLength(2);
    expect(MD_LINK_REL).toContain('noopener');
    expect(releaseMarkdownToHtml('[a](https://a.test)')).toContain('rel="noopener');
  });
});

describe('release note form', () => {
  const base = { title: 'Faster inbox', category: 'improved', summary: 'Replies load faster.' };
  it('accepts a minimal note', () => {
    expect(cleanReleaseNote(base)).toMatchObject({
      audience: 'all',
      audiencePlans: [],
      isPublic: false,
      docsUrl: '',
    });
  });
  it('limits the audience to known plans', () => {
    expect(
      cleanReleaseNote({ ...base, audience: 'plans', audiencePlans: ['growth', 'bogus', 'trial'] })
        .audiencePlans,
    ).toEqual(['trial', 'growth']);
    expect(
      cleanReleaseNote({ ...base, audience: 'plans', audiencePlans: 'scale' }).audiencePlans,
    ).toEqual(['scale']);
    expect(() => cleanReleaseNote({ ...base, audience: 'plans', audiencePlans: [] })).toThrow(
      /at least one plan/,
    );
  });
  it('refuses bad input with plain reasons', () => {
    expect(() => cleanReleaseNote({ ...base, title: 'x' })).toThrow(/title/);
    expect(() => cleanReleaseNote({ ...base, summary: '' })).toThrow(/summary/);
    expect(() => cleanReleaseNote({ ...base, category: 'news' })).toThrow(/category/);
    expect(() => cleanReleaseNote({ ...base, docsUrl: 'http://x.test' })).toThrow(/https/);
    expect(() => cleanReleaseNote({ ...base, noteDate: '27/12/2026' })).toThrow(/date/);
    expect(() =>
      cleanReleaseNote({ ...base, isPublic: 'on', audience: 'plans', audiencePlans: ['growth'] }),
    ).toThrow(/public/);
  });
  it('reads the publish time as India time', () => {
    const now = new Date('2026-12-27T00:00:00Z');
    expect(parsePublishAt('', now)).toBeNull();
    expect(parsePublishAt('2026-12-26T10:00', now)).toBeNull(); // in the past: now
    expect(parsePublishAt('2026-12-28T09:30', now)).toBe('2026-12-28T04:00:00.000Z');
    expect(() => parsePublishAt('2028-01-01T00:00', now)).toThrow(/year/);
    expect(() => parsePublishAt('soon', now)).toThrow(/valid/);
  });
});

describe('notices', () => {
  const note = {
    id: '0190a000-0000-7000-8000-000000000001',
    title: 'New <b>COD</b> rules',
    summary: 'Check "settings" & save.',
    category: 'action_needed' as const,
    docsUrl: null,
  };
  it('escapes the email and links to What is new and the unsubscribe page', () => {
    const m = releaseNoteEmail({
      to: 'a@x.test',
      name: 'Asha Rao',
      brandName: 'Chai & Co',
      note,
      readUrl: 'https://app.test/w/chai/whats-new#note-1',
      unsubscribeUrl: 'https://app.test/changelog/unsubscribe/tok',
    });
    expect(m.subject).toBe('Action needed: New <b>COD</b> rules');
    expect(m.html).not.toContain('<b>COD');
    expect(m.html).toContain('New &lt;b&gt;COD&lt;/b&gt; rules');
    expect(m.html).toContain('Chai &amp; Co');
    expect(m.html).toContain('https://app.test/changelog/unsubscribe/tok');
    expect(m.text).toContain('Hi Asha,');
  });
  it('builds a push that opens the note', () => {
    expect(releaseNotePushPayload({ slug: 'chai', note })).toMatchObject({
      url: `/w/chai/whats-new#note-${note.id}`,
      tag: `release-${note.id}`,
    });
  });
});

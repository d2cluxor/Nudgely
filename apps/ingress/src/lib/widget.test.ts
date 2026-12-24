import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { cleanConfig, scriptJson, tokenFromFile, widgetScript } from './widget';

const raw = {
  brand: 'Kesar </script><img src=x onerror=alert(1)>',
  phone: '919876543210',
  text: 'Hi! Send me offers (ref: WEB)',
  greeting: 'Hello \u2028 there',
  label: 'Chat with us',
  color: '#1f9d55',
  position: 'left',
  popup: { delay: 1, title: 'Get offers', text: 'Early access' },
  secret: 'never sent',
};

describe('website chat button script', () => {
  it('accepts only <24 letters/digits>.js', () => {
    expect(tokenFromFile(`${'a'.repeat(24)}.js`)).toBe('a'.repeat(24));
    expect(tokenFromFile(`${'a'.repeat(24)}.json`)).toBeNull();
    expect(tokenFromFile('../../etc.js')).toBeNull();
  });

  it('keeps only the fields the script needs, in safe shapes', () => {
    const c = cleanConfig(raw)!;
    expect(c).not.toHaveProperty('secret');
    expect(c.popup).toEqual({ delay: 2, title: 'Get offers', text: 'Early access' });
    expect(c.position).toBe('left');
    expect(cleanConfig({ ...raw, phone: '+91 98' })).toBeNull();
    expect(cleanConfig({ ...raw, color: 'red;background:url(x)' })!.color).toBe('#1f9d55');
    expect(cleanConfig({ ...raw, popup: { title: '' } })!.popup).toBeNull();
    expect(cleanConfig(null)).toBeNull();
  });

  it('embeds the settings so they cannot end the script or inject markup', () => {
    const js = widgetScript(cleanConfig(raw)!, 'a'.repeat(24));
    expect(js).not.toContain('</script>');
    expect(js).not.toContain('<img');
    expect(js).not.toContain('\u2028');
    expect(scriptJson('a&b<c>')).toBe('"a\\u0026b\\u003cc\\u003e"');
    expect(() => new Function(js)).not.toThrow();
  });

  it('adds the button, opens wa.me with the message, and shows the pop-up once', () => {
    const js = widgetScript(cleanConfig(raw)!, 'b'.repeat(24));
    const opened: string[] = [];
    const timers: Array<() => void> = [];
    const store = new Map<string, string>();
    // A tiny DOM: enough to run the script and inspect what it builds.
    type Node = {
      tag: string;
      style: string;
      text: string;
      attrs: Record<string, string>;
      children: Node[];
      listeners: Record<string, () => void>;
      innerHTML: string;
    };
    const make = (tag: string): Node & Record<string, unknown> => {
      const n: Node & Record<string, unknown> = {
        tag,
        style: '',
        text: '',
        attrs: {},
        children: [],
        listeners: {},
        innerHTML: '',
        setAttribute(k: string, v: string) {
          n.attrs[k] = v;
          if (k === 'style') n.style = v;
        },
        appendChild(c: Node) {
          n.children.push(c);
          return c;
        },
        addEventListener(k: string, f: () => void) {
          n.listeners[k] = f;
        },
        attachShadow() {
          return n;
        },
        remove() {
          n.removed = true;
        },
        focus() {},
      };
      Object.defineProperty(n, 'textContent', {
        set(v: string) {
          n.text = v;
        },
      });
      return n;
    };
    const body = make('body');
    const document = {
      readyState: 'complete',
      body,
      createElement: make,
      createTextNode: (t: string) => ({ tag: '#text', text: t, children: [] }),
      addEventListener() {},
      removeEventListener() {},
    };
    const window: Record<string, unknown> = { open: (u: string) => opened.push(u) };
    const ctx = {
      window,
      document,
      encodeURIComponent,
      String,
      Date,
      setTimeout: (f: () => void) => timers.push(f),
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
    };
    runInNewContext(js, ctx);
    const host = body.children[0]!;
    expect(host.attrs['data-nudgely']).toBe('chat');
    expect(host.style).toContain('left:20px');
    const find = (n: Node, tag: string): Node[] => [
      ...(n.tag === tag ? [n] : []),
      ...(n.children ?? []).flatMap((c) => find(c, tag)),
    ];
    const button = find(host, 'button')[0]!;
    expect(button.attrs['aria-label']).toBe('Chat with us on WhatsApp');
    button.listeners.click!();
    expect(opened).toEqual([
      'https://wa.me/919876543210?text=Hi!%20Send%20me%20offers%20(ref%3A%20WEB)',
    ]);
    // Brand name is text, never HTML.
    expect(find(host, 'strong')[0]!.text).toBe(raw.brand);
    expect(timers).toHaveLength(1);
    timers[0]!();
    expect([...store.keys()]).toEqual([`nudgely-popup-${'b'.repeat(8)}`]);
    expect(find(host, 'p').map((p) => p.text)).toEqual(['Get offers', 'Early access']);
    // A second page view: no pop-up.
    window.__nudgelyWidget = false;
    const before = timers.length;
    runInNewContext(js, ctx);
    expect(timers).toHaveLength(before);
  });
});

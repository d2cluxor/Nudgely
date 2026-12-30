import { Script } from 'node:vm';
import { assignArm, defaultPopup, type PopupDefinition } from '@nudgely/core';
import { describe, expect, it } from 'vitest';
import { compactJs, runtimeFor } from './popups-script';
import {
  handlePopupScript,
  handlePopupSubmit,
  handlePopupView,
  scriptConfig,
  signTicket,
  ticketAge,
  type PopupDeps,
  type SubmitArgs,
} from './popups';

const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWx';
const POPUP = '0190a0b0-c0d0-7e0f-8a1b-2c3d4e5f6a7b';
const VISITOR = 'visitor1234567890abcd';
const secret = Buffer.alloc(32, 7);
const NOW = 1_800_000_000_000;

function deps(def: PopupDefinition, over: Partial<PopupDeps> = {}) {
  const submitted: SubmitArgs[] = [];
  const views: string[] = [];
  const d: PopupDeps = {
    base: 'https://go.example.com/',
    config: async () => ({
      brand: 'Chai Co',
      popups: [
        {
          id: POPUP,
          version: 4,
          definition: def,
          quizLink: 'https://wa.me/919800000000?text=skin',
        },
      ],
    }),
    popup: async (_t, id) => (id === POPUP ? { version: 4, definition: def } : null),
    view: async (_t, _id, arm) => {
      views.push(arm);
      return true;
    },
    submit: async (a) => {
      submitted.push(a);
      return { status: 'ok', signupId: 'x', prize: a.prize };
    },
    limit: async () => null,
    secret,
    seed: () => 42,
    now: () => NOW,
    ...over,
  };
  return { d, submitted, views };
}

const req = (body: unknown) =>
  new Request('https://go.example.com/popups/x/submit', {
    method: 'POST',
    body: JSON.stringify(body),
  });
const arm = (def: PopupDefinition) => assignArm(POPUP, VISITOR, def.variants, def.holdoutPercent);
const good = (def: PopupDefinition, over: Record<string, unknown> = {}) => ({
  popupId: POPUP,
  version: 4,
  arm: arm(def),
  visitor: VISITOR,
  phone: '98765 43210',
  email: '',
  consent: { whatsapp: true, email: false },
  website: '',
  ticket: signTicket(secret, POPUP, VISITOR, NOW - 5000),
  page: 'https://shop.example/products/chai',
  ...over,
});

describe('script', () => {
  it('is small, valid JavaScript, and carries no codes or odds', async () => {
    const spin = defaultPopup('spin');
    const res = await handlePopupScript(`${TOKEN}.js`, deps(spin).d);
    const js = await res.text();
    expect(res.headers.get('content-type')).toMatch(/javascript/);
    expect(new TextEncoder().encode(js).length).toBeLessThan(15 * 1024);
    expect(() => new Script(js)).not.toThrow();
    expect(js).not.toMatch(/SPIN10|FREESHIP|codePool|"weight":40/);
    expect(js).toContain('5% off');
    expect(js).not.toMatch(/eval\(|new Function|setAttribute\('style'|innerHTML/);
  });

  it('includes only the parts in use, and every combination is valid JavaScript', () => {
    for (const spin of [false, true])
      for (const exit of [false, true])
        for (const stock of [false, true]) {
          const rt = runtimeFor({ spin, exit, stock });
          expect(() => new Script(`(function () {${rt}})`)).not.toThrow();
          expect(rt.includes('function drawWheel')).toBe(spin);
          expect(rt.includes('function backInStock')).toBe(stock);
          expect(rt.includes("'mouseout'")).toBe(exit);
          expect(rt).not.toContain('/*');
          expect(rt.length).toBeLessThan(13 * 1024);
        }
  });

  it('compaction keeps strings that matter', () => {
    expect(compactJs("  var a = b ? 'x' : c;\n  f(a, 1);")).toBe("var a=b?'x':c;\nf(a,1);");
  });

  it('a bad token or no live pop-ups gives an empty script, never an error', async () => {
    const { d } = deps(defaultPopup('classic'));
    expect(await (await handlePopupScript('nope.js', d)).text()).toMatch(/off/);
    expect(
      await (await handlePopupScript(`${TOKEN}.js`, { ...d, config: async () => null })).text(),
    ).toMatch(/off/);
    expect(
      await (
        await handlePopupScript(`${TOKEN}.js`, {
          ...d,
          config: async () => {
            throw new Error('db');
          },
        })
      ).text(),
    ).toMatch(/off/);
  });

  it('drops quiz links that are not wa.me', () => {
    const cfg = scriptConfig(
      { popups: [{ id: POPUP, version: 1, definition: {}, quizLink: 'javascript:alert(1)' }] },
      'https://go/',
      TOKEN,
    );
    expect(cfg!.popups[0]!.quizLink).toBeNull();
  });
});

describe('view', () => {
  it('checks the arm and returns a signed ticket', async () => {
    const def = defaultPopup('classic');
    const { d, views } = deps(def);
    const res = await handlePopupView(
      req({ popupId: POPUP, arm: arm(def), visitor: VISITOR }),
      TOKEN,
      d,
    );
    const body = (await res.json()) as { ticket: string };
    expect(res.status).toBe(200);
    expect(ticketAge(secret, body.ticket, POPUP, VISITOR, NOW + 3000)).toBe(3000);
    expect(ticketAge(secret, body.ticket, POPUP, 'othervisitor123456', NOW)).toBeNull();
    expect(views).toEqual(['A']);
    expect(
      (await handlePopupView(req({ popupId: POPUP, arm: 'B', visitor: VISITOR }), TOKEN, d)).status,
    ).toBe(409);
  });

  it('is rate limited', async () => {
    const def = defaultPopup('classic');
    const { d } = deps(def, { limit: async () => 30 });
    const res = await handlePopupView(
      req({ popupId: POPUP, arm: 'A', visitor: VISITOR }),
      TOKEN,
      d,
    );
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('30');
  });
});

describe('submit', () => {
  it('stores a sign-up with the stored consent text and an Indian number', async () => {
    const def = defaultPopup('classic');
    const { d, submitted } = deps(def);
    const res = await handlePopupSubmit(
      req(good(def, { consent: { whatsapp: true, email: true } })),
      TOKEN,
      d,
      { userAgent: 'UA', ipBucket: 'abc' },
    );
    expect(res.status).toBe(200);
    expect(submitted[0]).toMatchObject({
      phone: '+919876543210',
      arm: 'A',
      version: 4,
      email: null,
      prize: null,
      consent: [
        {
          channel: 'whatsapp',
          purpose: 'marketing',
          text: def.variants[0]!.content.consentWhatsApp,
        },
      ],
      evidence: { user_agent: 'UA', ip_network: 'abc', submitted_after_ms: 5000 },
    });
  });

  it('refuses bad input', async () => {
    const def = defaultPopup('classic');
    const { d, submitted } = deps(def);
    const status = async (over: Record<string, unknown>) =>
      (await handlePopupSubmit(req(good(def, over)), TOKEN, d)).status;
    expect(await status({ phone: '12345' })).toBe(422);
    expect(await status({ consent: { whatsapp: false } })).toBe(422);
    expect(await status({ version: 3 })).toBe(409);
    expect(await status({ arm: 'B' })).toBe(409);
    expect(await status({ visitor: 'x' })).toBe(400);
    expect(await status({ ticket: 'forged' })).toBe(400);
    expect(await status({ ticket: signTicket(secret, POPUP, VISITOR, NOW - 500) })).toBe(400); // too fast
    expect(
      (await handlePopupSubmit(new Request('https://x', { method: 'POST', body: '{' }), TOKEN, d))
        .status,
    ).toBe(400);
    expect(
      (
        await handlePopupSubmit(
          new Request('https://x', { method: 'POST', body: 'x'.repeat(9000) }),
          TOKEN,
          d,
        )
      ).status,
    ).toBe(413);
    expect(submitted).toHaveLength(0);
  });

  it('pretends to accept a filled-in hidden field, and stores nothing', async () => {
    const def = defaultPopup('classic');
    const { d, submitted } = deps(def);
    const res = await handlePopupSubmit(req(good(def, { website: 'http://spam' })), TOKEN, d);
    expect(res.status).toBe(200);
    expect(submitted).toHaveLength(0);
  });

  it('draws the prize on the server and returns the stored one for a repeat', async () => {
    const def = defaultPopup('spin');
    const { d, submitted } = deps(def);
    const body = (await (
      await handlePopupSubmit(req(good(def, { prize: { index: 3 } })), TOKEN, d)
    ).json()) as { prize: { index: number; code: string } };
    expect(submitted[0]!.prize).toMatchObject({ index: body.prize.index, code: body.prize.code });
    const again = deps(def, {
      submit: async () => ({
        status: 'duplicate',
        signupId: 'x',
        prize: { index: 0, label: '5% off', won: true, code: 'SPIN5' },
      }),
    });
    const dup = (await (await handlePopupSubmit(req(good(def)), TOKEN, again.d)).json()) as Record<
      string,
      unknown
    >;
    expect(dup).toMatchObject({ ok: true, duplicate: true, prize: { index: 0, code: 'SPIN5' } });
  });

  it('back in stock needs a product', async () => {
    const def = defaultPopup('back_in_stock');
    const { d, submitted } = deps(def);
    expect((await handlePopupSubmit(req(good(def)), TOKEN, d)).status).toBe(422);
    expect(
      (
        await handlePopupSubmit(
          req(good(def, { product: { product_id: '777001', variant_id: '42' } })),
          TOKEN,
          d,
        )
      ).status,
    ).toBe(200);
    expect(submitted[0]!.product).toEqual({ product_id: '777001', variant_id: '42' });
  });

  it('is rate limited per address', async () => {
    const def = defaultPopup('classic');
    const { d } = deps(def, { limit: async () => 120 });
    expect((await handlePopupSubmit(req(good(def)), TOKEN, d)).status).toBe(429);
  });

  it('without a ticket secret, uses the browser timing', async () => {
    const def = defaultPopup('classic');
    const { d, submitted } = deps(def, { secret: null });
    expect(
      (await handlePopupSubmit(req(good(def, { ticket: null, elapsed: 200 })), TOKEN, d)).status,
    ).toBe(400);
    expect(
      (await handlePopupSubmit(req(good(def, { ticket: null, elapsed: 4000 })), TOKEN, d)).status,
    ).toBe(200);
    expect(submitted).toHaveLength(1);
  });
});

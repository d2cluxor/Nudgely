import { ARM_JS, BUCKET_JS, MATCH_JS, type PublicPopup } from '@nudgely/core';
import { scriptJson } from './widget';

/**
 * The pop-up script served at GET /popups/<token>.js (G7). Plain ES5, no dependencies, no
 * cookies (localStorage only), no eval and no inline styles or handlers, so it works under a
 * strict Content-Security-Policy (styles go through constructable stylesheets, or one <style>
 * in the shadow root as a fallback). It lives in a shadow root, so the site's CSS cannot reach
 * it. Accessibility: a labelled modal dialog, focus moves in and is trapped, Esc and the close
 * button close it, focus returns to where it was, motion is reduced when the visitor asks.
 *
 * The browser decides targeting and the A/B arm (same rules as packages/core), but never the
 * prize: the server draws it and answers with the slice to stop the wheel on.
 */

export interface PopupScriptConfig {
  base: string;
  token: string;
  brand: string;
  popups: Array<PublicPopup & { quizLink: string | null }>;
}

export const POPUPS_OFF_SCRIPT = '/* Nudgely pop-ups: off */\n';

const CSS = [
  ':host{all:initial}',
  '.o{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(0,0,0,.45);font:15px/1.4 system-ui,sans-serif}',
  '.o.bl{align-items:flex-end;justify-content:flex-start;background:transparent;pointer-events:none}',
  '.o.br{align-items:flex-end;justify-content:flex-end;background:transparent;pointer-events:none}',
  '.c{position:relative;pointer-events:auto;box-sizing:border-box;width:100%;max-width:400px;max-height:calc(100vh - 32px);overflow:auto;border-radius:16px;padding:22px;box-shadow:0 12px 40px rgba(0,0,0,.3)}',
  '.c img{display:block;width:100%;max-height:160px;object-fit:cover;border-radius:10px;margin:0 0 12px}',
  'h2{margin:0 28px 6px 0;font-size:20px;line-height:1.25}',
  'p{margin:0 0 12px}',
  '.x{position:absolute;top:8px;right:8px;width:36px;height:36px;border:0;border-radius:50%;background:transparent;color:inherit;font-size:22px;cursor:pointer}',
  'label{display:block;margin:0 0 10px;font-size:14px}',
  'input[type=tel],input[type=email]{display:block;box-sizing:border-box;width:100%;margin-top:4px;padding:10px 12px;border:1px solid #999;border-radius:8px;font:inherit;color:#111;background:#fff}',
  '.k{display:flex;gap:8px;align-items:flex-start;font-size:13px}',
  '.k input{margin-top:2px;width:18px;height:18px;flex:none}',
  '.hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden}',
  '.b{display:block;width:100%;min-height:46px;margin-top:6px;border:0;border-radius:999px;font:inherit;font-weight:700;cursor:pointer}',
  '.b[disabled]{opacity:.6;cursor:wait}',
  '.q{text-align:center;line-height:46px;text-decoration:none}',
  '.e{color:#b00020;font-size:13px;min-height:1em}',
  '.code{display:flex;gap:8px;align-items:center;justify-content:space-between;margin:8px 0;padding:10px 12px;border:2px dashed currentColor;border-radius:10px;font-weight:700;font-size:18px;letter-spacing:.05em}',
  '.code button{border:0;border-radius:8px;padding:6px 10px;cursor:pointer}',
  '.w{position:relative;width:240px;max-width:100%;margin:0 auto 12px}',
  '.w svg{display:block;width:100%;height:auto;transition:transform 4s cubic-bezier(.17,.67,.2,1)}',
  '.w i{position:absolute;top:-4px;left:50%;margin-left:-10px;border:10px solid transparent;border-top:18px solid #111}',
  ':focus-visible{outline:3px solid #2563eb;outline-offset:2px}',
  '.n{position:fixed;left:12px;right:12px;bottom:12px;z-index:2147482999;font:600 15px system-ui,sans-serif;text-align:center}',
  '.n button,.m button{width:100%;min-height:46px;margin-top:8px;border:0;border-radius:999px;cursor:pointer;font:600 15px system-ui,sans-serif}',
  '@media (max-width:640px){.o.sheet{align-items:flex-end;justify-content:center;padding:0}.o.sheet .c{max-width:none;border-radius:16px 16px 0 0}.o.full{padding:0}.o.full .c{max-width:none;height:100%;max-height:none;border-radius:0}}',
  '@media (prefers-reduced-motion:reduce){.w svg{transition:none}}',
].join('');

/** The runtime; `C` is the config. Kept small: the whole file must stay under 15 KB. */
const RUNTIME = `
  var W = window, D = document, now = Date.now();
  var match = ${MATCH_JS};
  var bucket = ${BUCKET_JS};
  var arm = ${ARM_JS};
  function st(s, k, v) { try { if (v === undefined) return s.getItem(k); s.setItem(k, v); } catch (e) { return null; } }
  function ls(k, v) { try { return st(W.localStorage, k, v); } catch (e) { return null; } }
  function ss(k, v) { try { return st(W.sessionStorage, k, v); } catch (e) { return null; } }
  function rid() {
    var a = new Uint8Array(24), s = '', i, A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    if (W.crypto && W.crypto.getRandomValues) W.crypto.getRandomValues(a); else for (i = 0; i < 24; i++) a[i] = Math.random() * 256;
    for (i = 0; i < 24; i++) s += A.charAt(a[i] % 62);
    return s;
  }
  var vid = ls('ndg_vid');
  if (!/^[A-Za-z0-9]{12,40}$/.test(vid || '')) { vid = rid(); ls('ndg_vid', vid); }
  if (!ss('ndg_s')) { ss('ndg_s', '1'); ss('ndg_r', ls('ndg_f') ? '1' : '0'); if (!ls('ndg_f')) ls('ndg_f', String(now)); }
  var ctx = {};
  try { var j = D.getElementById('nudgely-context'); if (j) ctx = JSON.parse(j.textContent || '{}') || {}; } catch (e) {}
  if (W.NudgelyContext) ctx = W.NudgelyContext;
  var known = ls('ndg_sub') === '1' || /[?&]ndg_ct=/.test(location.search) || !!(ctx.customer && ctx.customer.subscribed);
  var mobile = (W.matchMedia && W.matchMedia('(max-width: 767px)').matches) || /Mobi|Android/i.test(navigator.userAgent);
  function post(path, body, cb) {
    try {
      fetch(C.base + '/popups/' + C.token + '/' + path, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify(body), credentials: 'omit' })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { j.status = r.status; return j; }); })
        .then(cb, function () { cb({ error: 'Network problem. Please try again.' }); });
    } catch (e) { cb({ error: 'Please try again.' }); }
  }
  function el(tag, cls, text, parent) {
    var e = D.createElement(tag);
    if (cls) e.className = cls;
    if (text) e.textContent = text;
    if (parent) parent.appendChild(e);
    return e;
  }
  function sheet(r) { try { var sh = new CSSStyleSheet(); sh.replaceSync(CSS); r.adoptedStyleSheets = [sh]; } catch (e) { el('style', '', CSS, r); } }
  function visit(p) {
    return { url: location.href, mobile: mobile, returning: ss('ndg_r') === '1', lastShownAt: Number(ls('ndg_p_' + p.id)) || null,
             shownThisSession: !!ss('ndg_ps_' + p.id), knownSubscriber: known, now: now };
  }
  function seen(p) { ls('ndg_p_' + p.id, String(Date.now())); ss('ndg_ps_' + p.id, '1'); }
  var open = false;
  function show(p, v, product) {
    if (open) return;
    open = true;
    seen(p);
    var c = v.content, d = v.design, ticket = null, shownAt = Date.now(), back = D.activeElement;
    post('view', { popupId: p.id, arm: v.key, visitor: vid }, function (r) { ticket = r.ticket || null; });
    var host = el('div');
    host.setAttribute('data-nudgely', 'popup');
    var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    sheet(root);
    var o = el('div', 'o ' + (d.position === 'bottom_left' ? 'bl ' : d.position === 'bottom_right' ? 'br ' : '') + d.mobileLayout, '', root);
    var card = el('div', 'c', '', o);
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.setAttribute('aria-labelledby', 'ndg-t');
    card.style.background = d.background; card.style.color = d.text;
    var x = el('button', 'x', '\\u00d7', card);
    x.type = 'button'; x.setAttribute('aria-label', 'Close');
    if (d.imageUrl) { var im = el('img', '', '', card); im.src = d.imageUrl; im.alt = ''; }
    var body = el('div', '', '', card);
    var h = el('h2', '', c.title, body); h.id = 'ndg-t';
    if (c.body) el('p', '', c.body, body);
    var wheel = null;
    if (p.kind === 'spin' && p.wheel.length) wheel = drawWheel(p.wheel, d.accent, body);
    var f = el('form', '', '', body);
    f.noValidate = true;
    function field(type, name, label, ac) {
      var l = el('label', '', label, f), i = el('input', '', '', l);
      i.type = type; i.name = name; i.autocomplete = ac;
      if (type === 'tel') { i.inputMode = 'tel'; i.placeholder = p.international ? '+91 98765 43210' : '98765 43210'; }
      return i;
    }
    var phone = field('tel', 'phone', 'WhatsApp number', 'tel');
    var email = c.emailField !== 'off' ? field('email', 'email', c.emailField === 'required' ? 'Email' : 'Email\\u0020(optional)', 'email') : null;
    function tick(text) { var l = el('label', 'k', '', f), i = el('input', '', '', l); i.type = 'checkbox'; el('span', '', text, l); return i; }
    var waBox = tick(c.consentWhatsApp);
    var emBox = email && c.consentEmail ? tick(c.consentEmail) : null;
    var hpw = el('div', 'hp', '', f); hpw.setAttribute('aria-hidden', 'true');
    var hp = el('input', '', '', hpw); hp.name = 'website'; hp.tabIndex = -1; hp.autocomplete = 'off';
    var err = el('p', 'e', '', f); err.setAttribute('role', 'alert');
    var btn = el('button', 'b', c.buttonLabel, f);
    btn.type = 'submit'; btn.style.background = d.accent; btn.style.color = '#fff';
    function close() {
      if (!host.parentNode) return;
      host.parentNode.removeChild(host); open = false;
      D.removeEventListener('keydown', key, true);
      try { if (back && back.focus) back.focus(); } catch (e) {}
    }
    function key(e) {
      if (e.key === 'Escape') { e.preventDefault(); close(); return; }
      if (e.key !== 'Tab') return;
      var q = card.querySelectorAll('button,input:not([tabindex="-1"]),a[href]'), list = [], i;
      for (i = 0; i < q.length; i++) if (!q[i].disabled && q[i].offsetParent !== null) list.push(q[i]);
      if (!list.length) return;
      var a = root.activeElement || D.activeElement, first = list[0], last = list[list.length - 1];
      if (e.shiftKey && (a === first || list.indexOf(a) < 0)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (a === last || list.indexOf(a) < 0)) { e.preventDefault(); first.focus(); }
    }
    D.addEventListener('keydown', key, true);
    x.addEventListener('click', close);
    o.addEventListener('click', function (e) { if (e.target === o) close(); });
    f.addEventListener('submit', function (e) {
      e.preventDefault();
      err.textContent = '';
      var digits = phone.value.replace(/[^0-9+]/g, '');
      if (!p.international && !/^(\\+?91)?[6-9][0-9]{9}$/.test(digits)) { err.textContent = 'Enter a 10-digit Indian mobile number.'; phone.focus(); return; }
      if (c.requireWhatsAppConsent && !waBox.checked) { err.textContent = 'Tick the box to get messages on WhatsApp.'; waBox.focus(); return; }
      btn.disabled = true;
      post('submit', {
        popupId: p.id, version: p.version, arm: v.key, visitor: vid, phone: phone.value, email: email ? email.value : '',
        consent: { whatsapp: waBox.checked, email: !!(emBox && emBox.checked) }, website: hp.value, ticket: ticket,
        elapsed: Date.now() - shownAt, page: location.origin + location.pathname, product: product || null
      }, function (r) {
        btn.disabled = false;
        if (!r.ok) { err.textContent = r.error || 'Something went wrong. Please try again.'; return; }
        if (waBox.checked) ls('ndg_sub', '1');
        ls('ndg_done_' + p.id, '1');
        if (wheel && r.prize) { f.style.display = 'none'; spin(wheel, p.wheel.length, r.prize.index, function () { done(r.prize); }); }
        else done(r.prize);
      });
    });
    function done(prize) {
      body.textContent = '';
      var t = el('h2', '', c.successTitle.replace('{prize}', prize ? prize.label : ''), body); t.id = 'ndg-t';
      if (prize && !prize.won) t.textContent = 'So close!';
      if (c.successBody && (!prize || prize.won)) el('p', '', c.successBody, body);
      if (prize && prize.code) {
        var b = el('div', 'code', '', body); el('span', '', prize.code, b);
        var cp = el('button', '', 'Copy', b); cp.type = 'button';
        cp.addEventListener('click', function () { try { navigator.clipboard.writeText(prize.code); cp.textContent = 'Copied'; } catch (e) {} });
      } else if (prize && prize.won) el('p', '', 'Your code is on its way on WhatsApp.', body);
      if (p.quizLink) { var a = el('a', 'b q', 'Find my products on WhatsApp', body); a.href = p.quizLink; a.target = '_blank'; a.rel = 'noopener'; a.style.background = d.accent; a.style.color = '#fff'; }
      var ok = el('button', 'b', 'Close', body); ok.type = 'button'; ok.addEventListener('click', close); ok.focus();
    }
    D.body.appendChild(host);
    (phone || x).focus();
  }
  /*S{*/function drawWheel(labels, accent, parent) {
    var n = labels.length, ns = 'http://www.w3.org/2000/svg', box = el('div', 'w', '', parent), i;
    var svg = D.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '-100 -100 200 200'); svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Prize wheel: ' + labels.join(', '));
    for (i = 0; i < n; i++) {
      var a0 = (i / n) * 2 * Math.PI - Math.PI / 2, a1 = ((i + 1) / n) * 2 * Math.PI - Math.PI / 2;
      var path = D.createElementNS(ns, 'path');
      path.setAttribute('d', 'M0 0L' + 98 * Math.cos(a0) + ' ' + 98 * Math.sin(a0) + 'A98 98 0 0 1 ' + 98 * Math.cos(a1) + ' ' + 98 * Math.sin(a1) + 'Z');
      path.setAttribute('fill', accent); path.setAttribute('fill-opacity', i % 2 ? '0.55' : '1'); path.setAttribute('stroke', '#fff');
      svg.appendChild(path);
      var t = D.createElementNS(ns, 'text'), mid = ((i + 0.5) / n) * 360;
      t.setAttribute('text-anchor', 'middle'); t.setAttribute('dominant-baseline', 'middle');
      t.setAttribute('font-size', n > 6 ? '9' : '11'); t.setAttribute('font-weight', '700'); t.setAttribute('fill', '#fff');
      t.setAttribute('transform', 'rotate(' + (mid - 90) + '),translate(58 0)');
      t.textContent = labels[i];
      svg.appendChild(t);
    }
    box.appendChild(svg); el('i', '', '', box);
    return svg;
  }
  function spin(svg, n, index, cb) {
    var seg = 360 / n, turn = 360 * 6 + (360 - (index * seg + seg / 2));
    svg.style.transform = 'rotate(' + turn + 'deg)';
    var reduce = W.matchMedia && W.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setTimeout(cb, reduce ? 50 : 4200);
  }/*}S*/
  function pick(p) { return arm(bucket(p.id + ':' + vid), p.variants, p.holdout); }
  function variantOf(p, a) { for (var i = 0; i < p.variants.length; i++) if (p.variants[i].key === a) return p.variants[i]; return null; }
  function arm_(p, fire) {
    var t = p.trigger, fired = false;
    function go() { if (!fired && !open) { fired = true; fire(); } }
    if (t.on === 'load') setTimeout(go, 800);
    else if (t.on === 'delay') setTimeout(go, Math.max(t.seconds, 1) * 1000);
    else if (t.on === 'scroll') W.addEventListener('scroll', function () {
      var h = D.documentElement, pc = ((W.scrollY + W.innerHeight) / Math.max(h.scrollHeight, 1)) * 100;
      if (pc >= t.scrollPercent) go();
    }, { passive: true });
    /*X{*/else if (t.on === 'exit') {
      D.addEventListener('mouseout', function (e) { if (!e.relatedTarget && e.clientY <= 0) go(); });
      var lastY = W.scrollY, lastT = Date.now(), maxY = 0;
      W.addEventListener('scroll', function () {
        var y = W.scrollY, n2 = Date.now();
        maxY = Math.max(maxY, y);
        if (mobile && n2 - now > 8000 && maxY > W.innerHeight && lastY - y > W.innerHeight * 0.3 && n2 - lastT < 400) go();
        if (n2 - lastT > 400) { lastY = y; lastT = n2; }
      }, { passive: true });
    }/*}X*/
  }
  /*B{*/function stock() {
    var pr = ctx.product, sel, i, v = null;
    if (!pr || !pr.variants) return null;
    var m = /[?&]variant=(\\d+)/.exec(location.search), inp = D.querySelector('form[action*="/cart/add"] [name="id"]');
    sel = (inp && inp.value) || (m && m[1]) || pr.selected;
    for (i = 0; i < pr.variants.length; i++) if (String(pr.variants[i].id) === String(sel)) v = pr.variants[i];
    return v && !v.available ? { product_id: String(pr.id), variant_id: String(v.id) } : null;
  }
  function backInStock(p) {
    var v = variantOf(p, pick(p)) || p.variants[0], btn = null;
    function check() {
      var s = stock();
      if (!s) { if (btn) { btn.parentNode.removeChild(btn); btn = null; } return; }
      if (btn) return;
      var formEl = D.querySelector('form[action*="/cart/add"]');
      btn = el('div', 'n');
      var host = btn.attachShadow ? btn.attachShadow({ mode: 'open' }) : btn;
      sheet(host);
      var w = el('div', formEl ? 'm' : 'n', '', host), b = el('button', '', v.content.buttonLabel, w);
      b.type = 'button'; b.style.background = v.design.accent; b.style.color = '#fff';
      b.addEventListener('click', function () { var s2 = stock(); if (s2) show(p, v, s2); });
      if (formEl && formEl.parentNode) formEl.parentNode.insertBefore(btn, formEl.nextSibling); else D.body.appendChild(btn);
    }
    check();
    D.addEventListener('change', function () { setTimeout(check, 50); });
    W.addEventListener('popstate', check);
  }/*}B*/
  var started = false, i, p;
  for (i = 0; i < C.popups.length; i++) {
    p = C.popups[i];
    if (p.kind === 'back_in_stock') { /*B{*/backInStock(p);/*}B*/ continue; }
    if (started || ls('ndg_done_' + p.id) || !match(p.targeting, visit(p))) continue;
    var a = pick(p);
    started = true;
    if (a === 'void') { seen(p); post('view', { popupId: p.id, arm: 'void', visitor: vid }, function () {}); continue; }
    (function (p, v) { arm_(p, function () { show(p, v, null); }); })(p, variantOf(p, a));
  }
`;

/**
 * Whitespace-only compaction of our own runtime (no renaming): drops indentation and the spaces
 * around operators and punctuation. Line breaks stay, so automatic semicolons are unchanged.
 * Safe because the runtime's string literals contain none of these spaced operator sequences.
 */
export function compactJs(js: string): string {
  return js
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join('\n')
    .replace(/ (===|!==|==|=|\+=|\+|-|\*|\/|<=|>=|<|>|\|\||&&|\?|:) /g, '$1')
    .replace(/, /g, ',')
    .replace(/; /g, ';')
    .replace(/ ?\{ ?/g, '{')
    .replace(/ \}/g, '}')
    .replace(/\) /g, ')')
    .replace(/ \(/g, '(');
}

const built = new Map<string, string>();
/** The runtime with only the parts this brand's pop-ups use (wheel, exit intent, back in stock). */
export function runtimeFor(f: { spin: boolean; exit: boolean; stock: boolean }): string {
  const key = `${+f.spin}${+f.exit}${+f.stock}`;
  let js = built.get(key);
  if (!js) {
    let src = RUNTIME;
    for (const [tag, on] of [
      ['S', f.spin],
      ['X', f.exit],
      ['B', f.stock],
    ] as const)
      src = on
        ? src.replaceAll(`/*${tag}{*/`, '').replaceAll(`/*}${tag}*/`, '')
        : src.replace(new RegExp(`/\\*${tag}\\{\\*/[\\s\\S]*?/\\*\\}${tag}\\*/`, 'g'), '');
    js = compactJs(src);
    built.set(key, js);
  }
  return js;
}

export function popupsScript(cfg: PopupScriptConfig): string {
  const rt = runtimeFor({
    spin: cfg.popups.some((p) => p.kind === 'spin'),
    exit: cfg.popups.some((p) => p.trigger.on === 'exit'),
    stock: cfg.popups.some((p) => p.kind === 'back_in_stock'),
  });
  return `/* Nudgely pop-ups */
(function () {
  if (window.__nudgelyPopups) return;
  window.__nudgelyPopups = true;
  var C = ${scriptJson(cfg)};
  var CSS = ${scriptJson(CSS)};
  function start() {
${rt}
}
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
`;
}

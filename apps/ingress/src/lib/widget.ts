/**
 * GET /widget/<token>.js: the website chat button and opt-in pop-up (migration 046).
 *
 * The script runs on the brand's own website, so it is small, has no dependencies, sets no
 * cookies and sends nothing back: it only opens wa.me with the message ready. The button lives
 * in a shadow root so the site's CSS cannot break it (and it cannot break the site). The pop-up
 * shows once per visitor (localStorage) and never asks for a phone number: the opt-in happens
 * when the customer sends the WhatsApp message from their own phone.
 */

export interface WidgetConfig {
  brand: string;
  phone: string;
  text: string;
  greeting: string;
  label: string;
  color: string;
  position: 'left' | 'right';
  popup: { delay: number; title: string; text: string } | null;
}

const TOKEN_RE = /^([A-Za-z0-9]{24})\.js$/;

export function tokenFromFile(file: string): string | null {
  return TOKEN_RE.exec(file)?.[1] ?? null;
}

/** Only the fields and shapes the script uses; anything else from the database is dropped. */
export function cleanConfig(raw: unknown): WidgetConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const c = raw as Record<string, unknown>;
  const s = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
  const phone = s(c.phone, 16);
  const text = s(c.text, 600);
  if (!/^[1-9][0-9]{6,14}$/.test(phone) || !text) return null;
  const color = /^#[0-9a-f]{6}$/i.test(s(c.color, 7)) ? s(c.color, 7) : '#1f9d55';
  const p = c.popup && typeof c.popup === 'object' ? (c.popup as Record<string, unknown>) : null;
  const delay = Number(p?.delay);
  return {
    brand: s(c.brand, 80),
    phone,
    text,
    greeting: s(c.greeting, 200),
    label: s(c.label, 30) || 'Chat with us',
    color,
    position: c.position === 'left' ? 'left' : 'right',
    popup:
      p && s(p.title, 60)
        ? {
            delay: Number.isFinite(delay) ? Math.min(Math.max(delay, 2), 120) : 8,
            title: s(p.title, 60),
            text: s(p.text, 200),
          }
        : null,
  };
}

/** JSON that is safe inside a <script> body (no "</script>", no line separators). */
export function scriptJson(v: unknown): string {
  return JSON.stringify(v)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export const OFF_SCRIPT = '/* Nudgely chat button: off */\n';

export function widgetScript(cfg: WidgetConfig, token: string): string {
  return `/* Nudgely chat button */
(function () {
  if (window.__nudgelyWidget) return;
  window.__nudgelyWidget = true;
  var c = ${scriptJson(cfg)};
  var key = 'nudgely-popup-${token.slice(0, 8)}';
  var link = 'https://wa.me/' + c.phone + '?text=' + encodeURIComponent(c.text);
  function el(tag, css, text) {
    var e = document.createElement(tag);
    if (css) e.setAttribute('style', css);
    if (text) e.textContent = text;
    return e;
  }
  function open() {
    window.open(link, '_blank', 'noopener');
  }
  function mount() {
    var host = el('div', 'position:fixed;z-index:2147483000;bottom:20px;' + c.position + ':20px;');
    host.setAttribute('data-nudgely', 'chat');
    var root = host.attachShadow ? host.attachShadow({ mode: 'open' }) : host;
    var font = 'font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;';
    var wrap = el('div', font + 'display:flex;flex-direction:column;gap:8px;align-items:' + (c.position === 'left' ? 'flex-start' : 'flex-end') + ';');
    if (c.greeting) {
      var g = el('div', 'max-width:240px;background:#fff;color:#111;border-radius:12px;padding:8px 12px;font-size:13px;line-height:1.35;box-shadow:0 4px 16px rgba(0,0,0,.15);');
      var b = el('strong', 'display:block;font-size:13px;', c.brand);
      g.appendChild(b);
      g.appendChild(document.createTextNode(c.greeting));
      wrap.appendChild(g);
    }
    var btn = el('button', 'all:unset;cursor:pointer;display:inline-flex;align-items:center;gap:8px;min-height:48px;padding:0 18px;border-radius:999px;color:#fff;font-weight:600;font-size:15px;box-shadow:0 6px 20px rgba(0,0,0,.2);background:' + c.color + ';');
    btn.setAttribute('type', 'button');
    btn.setAttribute('aria-label', /whatsapp/i.test(c.label) ? c.label : c.label + ' on WhatsApp');
    btn.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 11.5a8.4 8.4 0 0 1-12.4 7.4L3 21l2.1-5.4A8.5 8.5 0 1 1 21 11.5z"/></svg>';
    btn.appendChild(document.createTextNode(c.label));
    btn.addEventListener('click', open);
    wrap.appendChild(btn);
    root.appendChild(wrap);
    document.body.appendChild(host);
    if (c.popup) popup(root, font);
  }
  function popup(root, font) {
    try { if (localStorage.getItem(key)) return; } catch (e) { return; }
    setTimeout(function () {
      try { localStorage.setItem(key, String(Date.now())); } catch (e) {}
      var shade = el('div', font + 'position:fixed;inset:0;background:rgba(0,0,0,.35);display:flex;align-items:center;justify-content:center;padding:16px;');
      shade.setAttribute('role', 'dialog');
      shade.setAttribute('aria-modal', 'true');
      shade.setAttribute('aria-label', c.popup.title);
      var box = el('div', 'position:relative;max-width:360px;width:100%;background:#fff;color:#111;border-radius:16px;padding:20px;box-shadow:0 12px 40px rgba(0,0,0,.25);');
      var close = el('button', 'all:unset;cursor:pointer;position:absolute;top:10px;right:14px;font-size:20px;color:#666;', '\\u00d7');
      close.setAttribute('aria-label', 'Close');
      var t = el('p', 'margin:0 24px 6px 0;font-size:18px;font-weight:700;', c.popup.title);
      var p = el('p', 'margin:0 0 16px;font-size:14px;color:#444;line-height:1.4;', c.popup.text);
      var yes = el('button', 'all:unset;cursor:pointer;display:inline-flex;align-items:center;min-height:42px;padding:0 18px;border-radius:999px;color:#fff;font-weight:600;font-size:14px;background:' + c.color + ';', 'Yes, open WhatsApp');
      var no = el('button', 'all:unset;cursor:pointer;margin-left:12px;font-size:14px;color:#666;', 'No thanks');
      function done() { shade.remove(); }
      close.addEventListener('click', done);
      no.addEventListener('click', done);
      yes.addEventListener('click', function () { done(); open(); });
      shade.addEventListener('click', function (e) { if (e.target === shade) done(); });
      document.addEventListener('keydown', function esc(e) { if (e.key === 'Escape') { done(); document.removeEventListener('keydown', esc); } });
      box.appendChild(close); box.appendChild(t); box.appendChild(p); box.appendChild(yes); box.appendChild(no);
      shade.appendChild(box);
      root.appendChild(shade);
      yes.focus();
    }, c.popup.delay * 1000);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount);
  else mount();
})();
`;
}

import { register } from '@shopify/web-pixels-extension';

/**
 * Sends product views, add-to-cart and checkout starts to Nudgely ingress
 * (POST <endpoint>/storefront/<workspace id>/events) for browse and cart reminders.
 * Only shoppers we can recognise matter: a logged-in customer, or a visitor who arrived from one
 * of our messages (the ndg_ct click token on the landing URL). Anonymous visitors are not sent.
 */
const CLICK_TOKEN_PARAM = 'ndg_ct';
const TOKEN_KEY = 'nudgely_click_token';

register(({ analytics, browser, init, settings, customerPrivacy }) => {
  if (!settings.accountID || !settings.endpoint) return;
  const url = `${String(settings.endpoint).replace(/\/+$/, '')}/storefront/${settings.accountID}/events`;
  let privacy = init.customerPrivacy || {};
  customerPrivacy.subscribe('visitorConsentCollected', (e) => {
    privacy = e.customerPrivacy || privacy;
  });

  const customerId = (init.data && init.data.customer && init.data.customer.id) || null;

  async function clickToken(event) {
    try {
      const search =
        (event.context && event.context.document && event.context.document.location.search) || '';
      const fromUrl = new URLSearchParams(search).get(CLICK_TOKEN_PARAM);
      if (fromUrl && /^[A-Za-z0-9]{10}$/.test(fromUrl)) {
        await browser.sessionStorage.setItem(TOKEN_KEY, fromUrl);
        return fromUrl;
      }
      return (await browser.sessionStorage.getItem(TOKEN_KEY)) || null;
    } catch {
      return null;
    }
  }

  async function send(name, event, productId) {
    const token = await clickToken(event);
    if (!customerId && !token) return;
    const body = JSON.stringify({
      events: [
        {
          id: event.id,
          name,
          occurred_at: event.timestamp,
          customer_id: customerId,
          click_token: token,
          product_id: productId || null,
          consent: {
            analytics: privacy.analyticsProcessingAllowed ?? null,
            marketing: privacy.marketingAllowed ?? null,
          },
        },
      ],
    });
    try {
      await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        keepalive: true,
      });
    } catch {
      // Never break the storefront over analytics.
    }
  }

  analytics.subscribe('product_viewed', (event) => {
    const p = event.data && event.data.productVariant && event.data.productVariant.product;
    send('product_viewed', event, p && p.id);
  });
  analytics.subscribe('product_added_to_cart', (event) => {
    const m = event.data && event.data.cartLine && event.data.cartLine.merchandise;
    send('product_added_to_cart', event, m && m.product && m.product.id);
  });
  analytics.subscribe('checkout_started', (event) => {
    const c = event.data && event.data.checkout;
    const first = c && c.lineItems && c.lineItems[0];
    send(
      'checkout_started',
      event,
      first && first.variant && first.variant.product && first.variant.product.id,
    );
  });
});

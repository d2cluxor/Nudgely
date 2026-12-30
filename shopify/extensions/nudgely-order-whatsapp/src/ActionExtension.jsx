import '@shopify/ui-extensions/preact';
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';

// Relative URLs resolve against the app's application_url; Shopify adds the session token.
const ENDPOINT = '/api/shopify/extensions/order-message';

export default async () => {
  render(<Extension />, document.body);
};

const consentLine = (c) =>
  !c
    ? 'This customer has no WhatsApp number in Nudgely yet.'
    : c.consent.orderUpdates === 'granted' || c.consent.marketing === 'granted'
      ? `WhatsApp: order updates ${c.consent.orderUpdates}, offers ${c.consent.marketing}.`
      : 'No WhatsApp consent recorded: order-update templates may still be allowed; offers will not be sent.';

function Extension() {
  const orderId = shopify.data.selected?.[0]?.id;
  const [ctx, setCtx] = useState(null);
  const [templateId, setTemplateId] = useState('');
  const [values, setValues] = useState({});
  const [preview, setPreview] = useState('');
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch(`${ENDPOINT}?order_id=${encodeURIComponent(orderId)}`)
      .then((r) => r.json().then((d) => (r.ok ? d : Promise.reject(new Error(d.message)))))
      .then(setCtx)
      .catch((e) => setError(e.message || 'Could not reach Nudgely.'));
  }, [orderId]);

  const template = ctx?.templates.find((t) => t.id === templateId);

  async function post(previewOnly) {
    setBusy(true);
    setError('');
    try {
      const res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          order_id: orderId,
          template_id: templateId,
          variables: values,
          preview: previewOnly,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.message);
      setPreview(data.preview);
      if (!previewOnly) setResult(data.sent);
    } catch (e) {
      setError(e.message || 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  }

  if (result)
    return (
      <s-admin-action heading="Send WhatsApp message">
        {result.status === 'skipped' ? (
          <s-banner tone="warning" heading="Not sent">
            {`Nudgely did not send it: ${String(result.skipReason).replace(/_/g, ' ')}.`}
          </s-banner>
        ) : (
          <s-banner tone="success" heading="Queued">
            The message will go out within a minute.
          </s-banner>
        )}
        <s-button slot="primary-action" onClick={() => shopify.close()}>
          Done
        </s-button>
        <s-button slot="secondary-actions" onClick={() => shopify.close()}>
          Close
        </s-button>
      </s-admin-action>
    );

  return (
    <s-admin-action heading="Send WhatsApp message" loading={!ctx && !error}>
      <s-stack gap="base">
        {error ? <s-banner tone="critical">{error}</s-banner> : null}
        {ctx ? <s-text>{consentLine(ctx.contact)}</s-text> : null}
        {ctx ? (
          <s-select
            label="Template"
            value={templateId}
            onChange={(e) => {
              setTemplateId(e.currentTarget.value);
              setValues({});
              setPreview('');
            }}
          >
            <s-option value="">Pick an approved template</s-option>
            {ctx.templates.map((t) => (
              <s-option
                key={t.id}
                value={t.id}
              >{`${t.name} (${t.language}, ${t.category})`}</s-option>
            ))}
          </s-select>
        ) : null}
        {template?.slots.map((slot) => (
          <s-text-field
            key={slot}
            label={`Value for ${slot}`}
            value={values[slot] ?? ''}
            onChange={(e) => setValues({ ...values, [slot]: e.currentTarget.value })}
          />
        ))}
        {template ? (
          <s-button onClick={() => post(true)} disabled={busy}>
            Preview
          </s-button>
        ) : null}
        {preview ? (
          <s-box padding="base" background="subdued">
            <s-text>{preview}</s-text>
          </s-box>
        ) : null}
      </s-stack>
      <s-button
        slot="primary-action"
        disabled={!template || !ctx?.contact || busy}
        onClick={() => post(false)}
      >
        Send
      </s-button>
      <s-button slot="secondary-actions" onClick={() => shopify.close()}>
        Cancel
      </s-button>
    </s-admin-action>
  );
}

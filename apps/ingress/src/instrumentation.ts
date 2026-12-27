import type { Instrumentation } from 'next';

/**
 * Server errors (a page, route or action that threw) go to ALERT_WEBHOOK_URL as one short line:
 * route, error type and a short message; no request bodies, headers or cookies. With SENTRY_DSN
 * the error (scrubbed, with its stack trace) also goes to Sentry or a self-hosted GlitchTip.
 */
export const onRequestError: Instrumentation.onRequestError = async (err, request, context) => {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { reportError } = await import('@nudgely/core/alerts');
  const e = err instanceof Error ? err : new Error(String(err));
  const digest = (err as { digest?: string }).digest;
  reportError({
    source: 'ingress',
    title: `${context.routePath}: ${e.name}`,
    error: e,
    detail: {
      route: context.routePath,
      message: e.message.slice(0, 160),
      method: request.method,
      kind: context.routeType,
      digest,
    },
  });
};

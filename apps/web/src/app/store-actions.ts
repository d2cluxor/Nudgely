'use server';

import { revalidatePath } from 'next/cache';
import {
  StoreError,
  TEST_EVENT_KINDS,
  connectTestStore,
  disconnectShopifyStore,
  disconnectTestStore,
  requestShopifySync,
  sendTestStoreEvent,
  updateCodGateways,
  type TestEventKind,
  type TestShipmentStatus,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { sandboxChannelEnabled } from '@/lib/flags';
import { requireMembership } from '@/lib/session';
import type { FormState } from './actions';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof StoreError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError') return 'Your role cannot do this.';
  return null;
}

const OFF = 'The test store is turned off on this server.';

export async function connectTestStoreAction(slug: string, _prev: FormState): Promise<FormState> {
  if (!sandboxChannelEnabled()) return { error: OFF };
  try {
    await connectTestStore(appPool(), await actorFor(slug));
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/store`);
  return { ok: true };
}

export async function disconnectTestStoreAction(
  slug: string,
  _prev: FormState,
): Promise<FormState> {
  try {
    await disconnectTestStore(appPool(), await actorFor(slug));
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/store`);
  return { ok: true };
}

const RESULT: Record<TestEventKind, string> = {
  order: 'Order sent. It appears below within a minute, once the worker has processed it.',
  cod_order: 'Cash-on-delivery order sent. It appears below within a minute.',
  checkout:
    'Checkout sent. If it was quiet for 30 minutes or more, it is marked abandoned within a minute.',
  shipment:
    'Parcel update sent for their latest order. An order-update journey picks it up within a minute.',
  cancel:
    'Cancellation sent for their latest open order. An order-cancelled journey picks it up within a minute.',
  customer: 'Customer sent. They appear in Audience within a minute.',
  product_view:
    'Product view sent. A browse journey reminds them about an hour later if they do not add it to their cart.',
  add_to_cart:
    'Add to cart sent. A running browse reminder for them stops, as the cart journey takes over.',
  uninstall: 'Uninstall sent. Within a minute the store disconnects and running campaigns pause.',
};

export async function sendTestEventAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  if (!sandboxChannelEnabled()) return { error: OFF };
  const values = {
    kind: String(form.get('kind') ?? 'order'),
    phone: String(form.get('phone') ?? ''),
    email: String(form.get('email') ?? ''),
    firstName: String(form.get('firstName') ?? ''),
    amount: String(form.get('amount') ?? ''),
    linkCode: String(form.get('linkCode') ?? '').trim(),
    emailMarketing: form.get('emailMarketing') === 'on' ? 'on' : '',
    quiet: form.get('quiet') === 'on' ? 'on' : '',
    shipmentStatus: String(form.get('shipmentStatus') ?? 'shipped'),
    noTracking: form.get('noTracking') === 'on' ? 'on' : '',
    twoItems: form.get('twoItems') === 'on' ? 'on' : '',
    badAddress: form.get('badAddress') === 'on' ? 'on' : '',
    partial: form.get('partial') === 'on' ? 'on' : '',
  };
  if (!(TEST_EVENT_KINDS as readonly string[]).includes(values.kind))
    return { error: 'Choose what should happen.', values };
  const amount = values.amount ? Number(values.amount.replace(/,/g, '')) : 999;
  if (!Number.isFinite(amount))
    return { error: 'Enter the amount as a number, like 1499.', values };
  // Accept a full short link as well as the bare code.
  const code = values.linkCode.replace(/^.*\/l\//, '').replace(/[?#].*$/, '');
  try {
    await sendTestStoreEvent(appPool(), await actorFor(slug), {
      kind: values.kind as TestEventKind,
      phone: values.phone,
      email: values.email,
      firstName: values.firstName || null,
      amount,
      linkCode: code || null,
      emailMarketing: values.emailMarketing === 'on',
      quietMinutes: values.quiet === 'on' ? 45 : 0,
      shipmentStatus: values.shipmentStatus as TestShipmentStatus,
      noTracking: values.noTracking === 'on',
      twoItems: values.twoItems === 'on',
      badAddress: values.badAddress === 'on',
      partial: values.partial === 'on',
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/store`);
  return { ok: true, values: { ...values, result: RESULT[values.kind as TestEventKind] } };
}

export async function updateCodGatewaysAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const values = { names: String(form.get('names') ?? '') };
  try {
    const saved = await updateCodGateways(appPool(), await actorFor(slug), values.names);
    revalidatePath(`/w/${slug}/settings/store`);
    return {
      ok: true,
      values: { names: saved.join('\n'), result: 'Saved. New orders use this list.' },
    };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
}

export async function syncShopifyNowAction(slug: string, _prev: FormState): Promise<FormState> {
  try {
    await requestShopifySync(appPool(), await actorFor(slug));
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/store`);
  return { ok: true };
}

export async function disconnectShopifyAction(slug: string, _prev: FormState): Promise<FormState> {
  try {
    await disconnectShopifyStore(appPool(), credentialVault(), await actorFor(slug));
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/store`);
  return { ok: true };
}

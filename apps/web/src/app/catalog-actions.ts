'use server';

import { revalidatePath } from 'next/cache';
import { fetchCatalogProducts, whatsAppProviderFor } from '@nudgely/adapters';
import { ProviderError } from '@nudgely/core/ports';
import {
  CATALOG_ID_RE,
  CatalogError,
  InboxError,
  catalogAccount,
  recordCatalogSyncError,
  saveCatalogLink,
  searchChatProducts,
  sendProductMessage,
  storeCatalogProducts,
  unlinkCatalog,
  type ChatProducts,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { requireMembership, requireNoSendDuringViewAs } from '@/lib/session';
import { accountContext } from '@/lib/whatsapp';

async function actorFor(slug: string) {
  const { user, membership } = await requireMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

function friendly(err: unknown): string | null {
  if (err instanceof CatalogError || err instanceof InboxError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Your role cannot do this. Ask an owner or admin.';
  if (err instanceof ProviderError) {
    if (err.kind === 'auth_expired')
      return 'Meta refused access to the catalog. The Meta app needs the catalog_management permission, and the catalog must belong to the same business.';
    if (err.kind === 'bad_request')
      return 'Meta could not find that catalog for this WhatsApp account. Check the id in Commerce Manager.';
    if (err.kind === 'rate_limited')
      return 'Meta is limiting requests right now. Try again in a minute.';
    return 'Could not reach Meta. Try again.';
  }
  return null;
}

type Result = { ok?: boolean; error?: string; products?: number };

/** Catalogs already connected to the WhatsApp Business Account, to pick from. */
export async function findCatalogsAction(
  slug: string,
  accountId: string,
): Promise<{ catalogs?: Array<{ id: string; name: string }>; error?: string }> {
  const actor = await actorFor(slug);
  try {
    const a = await catalogAccount(appPool(), actor, accountId);
    const ctx = await accountContext(actor.workspaceId, a);
    return { catalogs: await whatsAppProviderFor(a.provider).listCatalogs(ctx) };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

async function syncNow(
  workspaceId: string,
  a: { id: string; provider: string },
  catalogId: string,
) {
  const startedAt = new Date();
  const ctx = await accountContext(workspaceId, a);
  try {
    const r = await fetchCatalogProducts(whatsAppProviderFor(a.provider), ctx, catalogId, 20);
    return await storeCatalogProducts(appPool(), workspaceId, a.id, catalogId, r.items, {
      complete: r.complete,
      startedAt,
    });
  } catch (err) {
    await recordCatalogSyncError(
      appPool(),
      workspaceId,
      a.id,
      friendly(err) ?? 'Could not read the catalog from Meta.',
    );
    throw err;
  }
}

/** Connect (or change) the number's catalog, set cart and profile options, and copy the products. */
export async function linkCatalogAction(
  slug: string,
  accountId: string,
  input: { catalogId: string; catalogName?: string; cartEnabled: boolean; catalogVisible: boolean },
): Promise<Result> {
  const actor = await actorFor(slug);
  const catalogId = input.catalogId.trim();
  if (!CATALOG_ID_RE.test(catalogId))
    return {
      error: 'A catalog id is a number. Find it in Meta Commerce Manager → Catalog → Settings.',
    };
  try {
    const a = await catalogAccount(appPool(), actor, accountId);
    const p = whatsAppProviderFor(a.provider);
    const ctx = await accountContext(actor.workspaceId, a);
    const connected = await p.listCatalogs(ctx);
    const found = connected.find((c) => c.id === catalogId);
    if (!found) await p.connectCatalog(ctx, catalogId);
    await p.setCommerceSettings(ctx, {
      cartEnabled: input.cartEnabled,
      catalogVisible: input.catalogVisible,
    });
    await saveCatalogLink(appPool(), actor, accountId, {
      catalogId,
      catalogName: found?.name ?? input.catalogName ?? null,
      cartEnabled: input.cartEnabled,
      catalogVisible: input.catalogVisible,
    });
    const products = await syncNow(actor.workspaceId, a, catalogId);
    revalidatePath(`/w/${slug}/settings/channels`);
    return { ok: true, products };
  } catch (err) {
    revalidatePath(`/w/${slug}/settings/channels`);
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

export async function syncCatalogAction(slug: string, accountId: string): Promise<Result> {
  const actor = await actorFor(slug);
  try {
    const a = await catalogAccount(appPool(), actor, accountId);
    if (!a.catalogId) return { error: 'Connect a catalog first.' };
    const products = await syncNow(actor.workspaceId, a, a.catalogId);
    revalidatePath(`/w/${slug}/settings/channels`);
    return { ok: true, products };
  } catch (err) {
    revalidatePath(`/w/${slug}/settings/channels`);
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

export async function unlinkCatalogAction(slug: string, accountId: string): Promise<Result> {
  const actor = await actorFor(slug);
  try {
    await unlinkCatalog(appPool(), actor, accountId);
    revalidatePath(`/w/${slug}/settings/channels`);
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

/** Inbox: products of the catalog this chat's number uses. */
export async function searchProductsAction(
  slug: string,
  contactId: string,
  q: string,
): Promise<ChatProducts & { error?: string }> {
  const actor = await actorFor(slug);
  try {
    return await searchChatProducts(appPool(), actor, contactId, q, 60);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { catalogId: null, products: [], error: msg };
    throw err;
  }
}

export async function sendProductsAction(
  slug: string,
  contactId: string,
  input: { retailerIds: string[]; catalog?: boolean; header?: string; body?: string },
): Promise<Result> {
  await requireNoSendDuringViewAs(slug); // starts sending to customers: never from view-as (109)
  const actor = await actorFor(slug);
  try {
    await sendProductMessage(appPool(), actor, contactId, {
      retailerIds: input.retailerIds.slice(0, 30),
      ...(input.catalog ? { catalog: true } : {}),
      header: input.header ?? null,
      body: input.body ?? null,
    });
    revalidatePath(`/w/${slug}/inbox`);
    return { ok: true };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
}

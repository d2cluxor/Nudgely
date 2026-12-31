'use server';

import { revalidatePath } from 'next/cache';
import { warehouseSandboxDir, warehouseWriterFor } from '@nudgely/adapters';
import {
  BenchmarkError,
  WarehouseExportError,
  createWarehouseExport,
  disconnectWarehouseExport,
  requestWarehouseExportRun,
  resetWarehouseExport,
  saveBenchmarkSettings,
  updateWarehouseExport,
} from '@nudgely/db';
import { appPool } from '@/lib/db';
import { credentialVault } from '@/lib/keys';
import { requireMembership, requireRealMembership, verificationBlock } from '@/lib/session';
import type { FormState } from './actions';

// H4: data warehouse export (BigQuery, S3 / R2) and benchmark settings. Every action reads the
// signed-in member itself. Exports use requireRealMembership: staff viewing a brand can never
// configure them (keys, personal data leaving the platform).

export type WarehouseConnectState = FormState & { hashKey?: string };

async function realActor(slug: string) {
  const { user, membership } = await requireRealMembership(slug);
  return { workspaceId: membership.workspaceId, userId: user.id, role: membership.role };
}

const writerFor: Parameters<typeof createWarehouseExport>[2] = (t) =>
  warehouseWriterFor(t, { sandboxDir: warehouseSandboxDir() });

function friendly(err: unknown): string | null {
  if (err instanceof WarehouseExportError || err instanceof BenchmarkError) return err.message;
  if (err instanceof Error && err.name === 'ForbiddenError')
    return 'Only the owner, an admin or a developer can manage data exports.';
  return null;
}

const text = (form: FormData, k: string) => String(form.get(k) ?? '').trim();
const path = (slug: string) => `/w/${slug}/settings/data-export`;

/** Checks the key, stores it encrypted, and returns the hash key (shown once). */
export async function connectWarehouseAction(
  slug: string,
  destination: 's3' | 'bigquery',
  _prev: WarehouseConnectState,
  form: FormData,
): Promise<WarehouseConnectState> {
  const blocked = await verificationBlock(slug);
  if (blocked) return { error: blocked };
  const actor = await realActor(slug);
  const values = {
    name: text(form, 'name'),
    bucket: text(form, 'bucket'),
    prefix: text(form, 'prefix'),
    region: text(form, 'region'),
    endpoint: text(form, 'endpoint'),
    format: text(form, 'format'),
    accessKeyId: text(form, 'accessKeyId'),
    projectId: text(form, 'projectId'),
    dataset: text(form, 'dataset'),
    location: text(form, 'location'),
    schedule: text(form, 'schedule'),
  };
  try {
    const r = await createWarehouseExport(appPool(), credentialVault(), writerFor, actor, {
      destination,
      ...values,
      includePii: form.get('includePii') === 'on',
      tables: form.getAll('tables').map(String),
      secretAccessKey: String(form.get('secretAccessKey') ?? ''),
      serviceAccountJson: String(form.get('serviceAccountJson') ?? ''),
    });
    revalidatePath(path(slug));
    return { ok: true, hashKey: r.hashKey };
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg, values };
    throw err;
  }
}

export async function updateWarehouseAction(
  slug: string,
  exportId: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const actor = await realActor(slug);
  try {
    await updateWarehouseExport(appPool(), actor, exportId, {
      schedule: text(form, 'schedule'),
      includePii: form.get('includePii') === 'on',
      tables: form.getAll('tables').map(String),
      alertAfterFailures: text(form, 'alertAfterFailures'),
    });
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(path(slug));
  return { ok: true };
}

async function simple(
  slug: string,
  fn: (actor: Awaited<ReturnType<typeof realActor>>) => Promise<void>,
): Promise<FormState> {
  const actor = await realActor(slug);
  try {
    await fn(actor);
  } catch (err) {
    const msg = friendly(err);
    if (msg) return { error: msg };
    throw err;
  }
  revalidatePath(path(slug));
  return { ok: true };
}

export async function pauseWarehouseAction(
  slug: string,
  exportId: string,
  pause: boolean,
  _prev?: FormState,
): Promise<FormState> {
  return simple(slug, (a) =>
    updateWarehouseExport(appPool(), a, exportId, { status: pause ? 'paused' : 'active' }),
  );
}

export async function runWarehouseNowAction(
  slug: string,
  exportId: string,
  _prev?: FormState,
): Promise<FormState> {
  return simple(slug, (a) => requestWarehouseExportRun(appPool(), a, exportId));
}

export async function resetWarehouseAction(
  slug: string,
  exportId: string,
  _prev?: FormState,
): Promise<FormState> {
  return simple(slug, (a) => resetWarehouseExport(appPool(), a, exportId));
}

export async function disconnectWarehouseAction(
  slug: string,
  exportId: string,
  _prev?: FormState,
): Promise<FormState> {
  return simple(slug, (a) => disconnectWarehouseExport(appPool(), credentialVault(), a, exportId));
}

/** Benchmark category and opt-out (owner, admin). */
export async function saveBenchmarkSettingsAction(
  slug: string,
  _prev: FormState,
  form: FormData,
): Promise<FormState> {
  const { user, membership } = await requireMembership(slug);
  try {
    await saveBenchmarkSettings(
      appPool(),
      { workspaceId: membership.workspaceId, userId: user.id, role: membership.role },
      { category: text(form, 'category') || null, contribute: form.get('contribute') === 'on' },
    );
  } catch (err) {
    if (err instanceof BenchmarkError) return { error: err.message };
    if (err instanceof Error && err.name === 'ForbiddenError')
      return { error: 'Only the owner or an admin can change this.' };
    throw err;
  }
  revalidatePath(`/w/${slug}/settings/benchmarks`);
  revalidatePath(`/w/${slug}/analytics`);
  return { ok: true };
}

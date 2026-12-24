import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { ProviderError } from '@nudgely/core/ports';
import {
  CredentialVault,
  connectMetaWhatsApp,
  createPool,
  createWorkspace,
  processInboundMessage,
  type Membership,
} from '@nudgely/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TaskContext } from '../task';
import { mediaDownload } from './media';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('media-download task against Postgres', () => {
  const pool = createPool(url ?? '');
  const vault = new CredentialVault(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const digits = String(Date.now()).slice(-9);
  const owner = { id: randomUUID(), email: `media-job-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  const logs: Array<[string, string, unknown]> = [];

  const mid = (name: string) => `${name}-${run}`;
  const inbound = (mediaId: string) =>
    processInboundMessage(pool, ws.workspaceId, {
      channelAccountId: accountId,
      providerMessageId: `wamid.${randomUUID()}`,
      from: `+9197${digits.slice(-8)}`,
      type: 'media',
      receivedAt: new Date(),
      media: { kind: 'image', id: mediaId, mime: 'image/jpeg' },
    });
  const statusOf = async (mediaId: string) =>
    (
      await pool.query<{ status: string; attempts: number }>(
        `select status, attempts from media_files where provider_media_id = $1`,
        [mediaId],
      )
    ).rows[0];
  const runTask = (downloader: NonNullable<TaskContext['services']['mediaDownloader']>) =>
    mediaDownload.run({ workspaceId: ws.workspaceId }, {
      pool,
      log: (level: string, msg: string, data?: unknown) => logs.push([level, msg, data]),
      enqueue: () => {},
      services: { vault, mediaDownloader: downloader },
    } as unknown as TaskContext);

  beforeAll(async () => {
    await pool.query('insert into users (id, email) values ($1, $2)', [owner.id, owner.email]);
    ws = await createWorkspace(pool, owner.id, { name: 'Media Job Co', slug: `media-job-${run}` });
    const as = { workspaceId: ws.workspaceId, userId: owner.id, role: 'owner' as const };
    accountId = (
      await connectMetaWhatsApp(pool, vault, as, {
        wabaId: `1022${digits}`,
        phoneNumberId: `1065${digits}`,
        accessToken: `EAAG${'y'.repeat(120)}${run}`,
        phoneE164: '+919800000002',
        verifiedName: 'Media Job Co',
      })
    ).id;
  });
  afterAll(async () => {
    await pool.end();
  });

  it('downloads with the number’s token, retries a network error, and gives up on a file too big', async () => {
    await inbound(mid('ok-1'));
    await inbound(mid('flaky-1'));
    await inbound(mid('huge-1'));
    const seen: Array<{ id: string; token: string }> = [];
    await runTask(async (provider, ctx, mediaId, opts) => {
      expect(provider).toBe('meta_cloud');
      expect(opts.maxBytes).toBe(16 * 1024 * 1024);
      const token = String(await ctx.credentials.use(async (s) => s.toString('utf8')));
      seen.push({ id: mediaId, token });
      if (mediaId === mid('flaky-1'))
        throw new ProviderError('provider_unavailable', true, 'network');
      if (mediaId === mid('huge-1')) throw new ProviderError('bad_request', false, 'too_large');
      return { bytes: new Uint8Array([0xff, 0xd8, 0xff]), mime: 'image/jpeg' };
    });
    expect(seen.map((s) => s.id).sort()).toEqual([mid('flaky-1'), mid('huge-1'), mid('ok-1')]);
    expect(seen.every((s) => s.token.startsWith('EAAG'))).toBe(true);
    expect(await statusOf(mid('ok-1'))).toEqual({ status: 'stored', attempts: 1 });
    expect(await statusOf(mid('flaky-1'))).toEqual({ status: 'pending', attempts: 1 });
    expect(await statusOf(mid('huge-1'))).toMatchObject({ status: 'too_large' });
    expect(logs.at(-1)?.[2]).toMatchObject({ stored: 1, retry: 1, failed: 1 });

    // Not due again yet (it waits longer after each try).
    const again: string[] = [];
    await runTask(async (_p, _c, id) => {
      again.push(id);
      return { bytes: new Uint8Array([1]), mime: null };
    });
    expect(again).toEqual([]);
  });
});

import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { parquetReadObjects } from 'hyparquet';
import { EMPTY_WATERMARK, WAREHOUSE_TABLES, toExportRow } from '@nudgely/core';
import { WarehouseError } from '@nudgely/core/ports';
import {
  BigQueryWarehouseWriter,
  S3WarehouseWriter,
  SandboxWarehouseWriter,
  encodeParquet,
  sigV4Authorization,
  warehouseWriterFor,
} from './warehouse';

const creds = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
};
const hash = (v: string) => `h:${v}`;
const contactRow = (n: number, extra: Record<string, unknown> = {}) =>
  toExportRow(
    WAREHOUSE_TABLES.contacts,
    {
      id: `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`,
      first_name: 'Asha',
      phone: `+9198000000${String(n).padStart(2, '0')}`,
      total_orders: n,
      total_spent: '10.5',
      tags: ['vip'],
      erased: false,
      updated_at: new Date('2026-12-01T00:00:00Z'),
      ...extra,
    },
    { includePii: false, hash },
  );

describe('SigV4', () => {
  it('matches the AWS documentation example (GET Object with Range)', () => {
    const auth = sigV4Authorization(
      {
        method: 'GET',
        path: '/test.txt',
        headers: {
          host: 'examplebucket.s3.amazonaws.com',
          range: 'bytes=0-9',
          'x-amz-content-sha256':
            'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
          'x-amz-date': '20130524T000000Z',
        },
        payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      },
      creds,
      'us-east-1',
      '20130524T000000Z',
    );
    expect(auth).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
  });
});

describe('S3 writer', () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const okFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response('', { status: 200 });
  }) as unknown as typeof fetch;

  it('puts virtual-hosted objects on AWS and path-style on R2', async () => {
    calls.length = 0;
    const aws = new S3WarehouseWriter(
      {
        bucket: 'chaico-data',
        prefix: 'nudgely',
        region: 'ap-south-1',
        endpoint: null,
        format: 'ndjson',
      },
      creds,
      {
        fetch: okFetch,
        now: () => new Date('2026-12-31T00:00:00Z'),
      },
    );
    const r = await aws.write({
      table: WAREHOUSE_TABLES.contacts,
      rows: [contactRow(1)],
      after: EMPTY_WATERMARK,
      firstAt: new Date('2026-12-30T20:00:00Z'),
    });
    expect(r.location).toBe('nudgely/contacts/dt=2026-12-31/19700101T000000Z_000000000000.ndjson');
    expect(calls[0]!.url).toBe(
      `https://chaico-data.s3.ap-south-1.amazonaws.com/${r.location.replace('=', '%3D')}`,
    ); // SigV4 encodes "="
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/20261231\/ap-south-1\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/,
    );
    expect(h.host).toBeUndefined();
    const body = new TextDecoder().decode(calls[0]!.init.body as Uint8Array);
    expect(JSON.parse(body.trim())).toMatchObject({ phone: null, phone_hash: 'h:+919800000001' });

    const r2 = new S3WarehouseWriter(
      {
        bucket: 'b-1x',
        prefix: 'x',
        region: 'auto',
        endpoint: 'https://acc.r2.cloudflarestorage.com',
        format: 'parquet',
      },
      creds,
      { fetch: okFetch },
    );
    await r2.verify();
    expect(calls[1]!.url).toBe(
      'https://acc.r2.cloudflarestorage.com/b-1x/x/_nudgely/connection-check.txt',
    );
  });

  it('maps S3 errors', async () => {
    const f = (status: number, code: string) =>
      (async () =>
        new Response(`<Error><Code>${code}</Code></Error>`, { status })) as unknown as typeof fetch;
    const mk = (fetchImpl: typeof fetch) =>
      new S3WarehouseWriter(
        { bucket: 'abc', prefix: '', region: 'ap-south-1', endpoint: null, format: 'ndjson' },
        creds,
        { fetch: fetchImpl },
      );
    await expect(mk(f(403, 'AccessDenied')).verify()).rejects.toMatchObject({
      code: 'forbidden',
      retryable: false,
    });
    await expect(mk(f(403, 'InvalidAccessKeyId')).verify()).rejects.toMatchObject({ code: 'auth' });
    await expect(mk(f(404, 'NoSuchBucket')).verify()).rejects.toMatchObject({ code: 'not_found' });
    await expect(mk(f(503, 'SlowDown')).verify()).rejects.toMatchObject({
      code: 'unavailable',
      retryable: true,
    });
    const down = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    await expect(mk(down).verify()).rejects.toBeInstanceOf(WarehouseError);
  });
});

describe('Parquet', () => {
  it('writes typed columns that read back', async () => {
    const rows = [
      contactRow(1),
      contactRow(2, { erased: true, erased_at: new Date('2026-12-02T00:00:00Z') }),
    ];
    const bytes = encodeParquet(WAREHOUSE_TABLES.contacts, rows);
    expect(new TextDecoder().decode(bytes.slice(0, 4))).toBe('PAR1');
    const ab = bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
    const back = (await parquetReadObjects({ file: ab })) as Array<Record<string, unknown>>;
    expect(back).toHaveLength(2);
    expect(back[0]).toMatchObject({
      total_orders: 1,
      total_spent: 10.5,
      erased: false,
      phone: null,
      phone_hash: 'h:+919800000001',
      tags: '["vip"]',
    });
    expect((back[0]!.updated_at as Date).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(back[1]).toMatchObject({ erased: true, phone_hash: null });
  });
});

describe('BigQuery writer', () => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sa = {
    client_email: 'n@p.iam.gserviceaccount.com',
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };

  it('creates the table, loads into a stage table and merges', async () => {
    const seen: Array<{ method: string; url: string; body: string }> = [];
    const fake = (async (url: string, init: RequestInit) => {
      const method = init.method ?? 'GET';
      const body =
        init.body instanceof Uint8Array || Buffer.isBuffer(init.body)
          ? Buffer.from(init.body as Uint8Array).toString()
          : String(init.body ?? '');
      seen.push({ method, url, body });
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
      if (url.startsWith('https://oauth2.googleapis.com/token'))
        return json({ access_token: 'tok', expires_in: 3600 });
      if (url.includes('/tables/contacts') && method === 'GET') return json({ error: {} }, 404);
      if (url.endsWith('/tables') && method === 'POST') return json({});
      if (url.includes('/upload/') && method === 'POST')
        return json({ jobReference: { jobId: 'load1' } });
      if (url.includes('/jobs/load1')) return json({ status: { state: 'DONE' } });
      if (url.endsWith('/queries')) return json({ jobComplete: true });
      return json({}, 500);
    }) as unknown as typeof fetch;
    const w = new BigQueryWarehouseWriter(
      { projectId: 'chaico-data', dataset: 'nudgely', location: 'asia-south1' },
      sa,
      { fetch: fake, pollMs: 0 },
    );
    const r = await w.write({
      table: WAREHOUSE_TABLES.contacts,
      rows: [contactRow(1)],
      after: EMPTY_WATERMARK,
      firstAt: new Date(),
    });
    expect(r).toEqual({ rows: 1, location: 'chaico-data.nudgely.contacts' });
    const create = seen.find((s) => s.url.endsWith('/tables') && s.method === 'POST')!;
    expect(JSON.parse(create.body).schema.fields).toContainEqual({
      name: 'total_spent',
      type: 'FLOAT64',
      mode: 'NULLABLE',
    });
    const load = seen.find((s) => s.url.includes('/upload/'))!;
    expect(load.url).toBe(
      'https://www.googleapis.com/upload/bigquery/v2/projects/chaico-data/jobs?uploadType=multipart',
    );
    expect(load.body).toContain('"tableId":"_nudgely_stage_contacts"');
    expect(load.body).toContain('"writeDisposition":"WRITE_TRUNCATE"');
    expect(load.body).toContain('"location":"asia-south1"');
    const q = JSON.parse(seen.find((s) => s.url.endsWith('/queries'))!.body);
    expect(q.query).toMatch(
      /MERGE `chaico-data.nudgely.contacts` T USING `chaico-data.nudgely._nudgely_stage_contacts` S ON T.`id` = S.`id`/,
    );
    expect(q.query).toMatch(/TRUNCATE TABLE `chaico-data.nudgely._nudgely_stage_contacts`/);
    expect(q).toMatchObject({ useLegacySql: false, location: 'asia-south1' });
  });

  it('reports a refused key', async () => {
    const fake = (async () =>
      new Response(JSON.stringify({ error: 'invalid_grant' }), {
        status: 400,
      })) as unknown as typeof fetch;
    const w = new BigQueryWarehouseWriter(
      { projectId: 'chaico-data', dataset: 'nudgely', location: 'asia-south1' },
      sa,
      { fetch: fake },
    );
    await expect(w.verify()).rejects.toMatchObject({ code: 'auth' });
  });
});

describe('sandbox writer', () => {
  let dir = '';
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('writes S3-layout files and overwrites the same window (idempotent)', async () => {
    dir = await mkdtemp(join(tmpdir(), 'nudgely-wh-'));
    const w = warehouseWriterFor(
      {
        destination: 's3',
        config: {
          bucket: 'b-1x',
          prefix: 'nudgely',
          region: 'ap-south-1',
          endpoint: null,
          format: 'ndjson',
        },
        credentials: creds,
      },
      { sandboxDir: dir },
    );
    expect(w).toBeInstanceOf(SandboxWarehouseWriter);
    const batch = {
      table: WAREHOUSE_TABLES.contacts,
      rows: [contactRow(1)],
      after: EMPTY_WATERMARK,
      firstAt: new Date('2026-12-30T20:00:00Z'),
    };
    await w.write(batch);
    await w.write(batch);
    const files = await readdir(join(dir, 's3', 'b-1x', 'nudgely', 'contacts', 'dt=2026-12-31'));
    expect(files).toEqual(['19700101T000000Z_000000000000.ndjson']);
  });

  it('merges on the key in BigQuery layout', async () => {
    dir = await mkdtemp(join(tmpdir(), 'nudgely-wh-'));
    const w = new SandboxWarehouseWriter(
      {
        destination: 'bigquery',
        config: { projectId: 'chaico-data', dataset: 'nudgely', location: 'asia-south1' },
        credentials: { client_email: 'x', private_key: 'y' },
      },
      dir,
    );
    await w.write({
      table: WAREHOUSE_TABLES.contacts,
      rows: [contactRow(1), contactRow(2)],
      after: EMPTY_WATERMARK,
      firstAt: new Date(),
    });
    await w.write({
      table: WAREHOUSE_TABLES.contacts,
      rows: [contactRow(2, { erased: true })],
      after: EMPTY_WATERMARK,
      firstAt: new Date(),
    });
    const lines = (
      await readFile(join(dir, 'bigquery', 'chaico-data', 'nudgely', 'contacts.ndjson'), 'utf8')
    )
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines.find((l) => l.total_orders === 2)).toMatchObject({
      erased: true,
      phone_hash: null,
    });
  });
});

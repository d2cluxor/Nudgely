import { describe, expect, it } from 'vitest';
import {
  EMPTY_WATERMARK,
  WAREHOUSE_TABLES,
  WAREHOUSE_TABLE_NAMES,
  WarehouseInputError,
  advanceWatermark,
  exportObjectKey,
  exportRetryDelayMs,
  inWindow,
  isIndiaRegion,
  nextRunAfterFailure,
  nextScheduledRun,
  pageIsLast,
  parseBigQueryConfig,
  parseS3Config,
  parseS3Credentials,
  parseServiceAccountKey,
  s3IamPolicy,
  settledUntil,
  shouldAlertExport,
  toExportRow,
  toNdjson,
  watermarkParams,
} from './warehouse';

const T = (s: string) => new Date(s);
const id = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

describe('watermarks', () => {
  it('empty watermark means backfill from the floor', () => {
    const p = watermarkParams(EMPTY_WATERMARK);
    expect(p.at.toISOString()).toBe('1970-01-01T00:00:00.000Z');
    expect(p.id).toBe('00000000-0000-0000-0000-000000000000');
  });

  it('settles a few minutes behind now', () => {
    expect(settledUntil(T('2026-12-31T10:00:00Z')).toISOString()).toBe('2026-12-31T09:55:00.000Z');
  });

  it('window is (watermark, until] with id as tie-breaker', () => {
    const w = { at: T('2026-12-01T00:00:00Z'), id: id(5) };
    const until = T('2026-12-02T00:00:00Z');
    expect(inWindow(w, until, T('2026-12-01T00:00:00Z'), id(5))).toBe(false); // the last row copied
    expect(inWindow(w, until, T('2026-12-01T00:00:00Z'), id(4))).toBe(false);
    expect(inWindow(w, until, T('2026-12-01T00:00:00Z'), id(6))).toBe(true); // same time, later id
    expect(inWindow(w, until, T('2026-12-02T00:00:00Z'), id(1))).toBe(true); // until is inclusive
    expect(inWindow(w, until, T('2026-12-02T00:00:01Z'), id(1))).toBe(false); // not settled yet
  });

  it('advances to the largest key, never backwards and never past until', () => {
    const w = { at: T('2026-12-01T00:00:00Z'), id: id(5) };
    const until = T('2026-12-02T00:00:00Z');
    const next = advanceWatermark(
      w,
      [
        { at: T('2026-12-01T05:00:00Z'), id: id(1) },
        { at: T('2026-12-01T05:00:00Z'), id: id(9) },
        { at: T('2026-12-01T03:00:00Z'), id: id(99) },
        { at: T('2026-12-03T00:00:00Z'), id: id(2) },
      ],
      until,
    );
    expect(next).toEqual({ at: T('2026-12-01T05:00:00Z'), id: id(9) });
    expect(advanceWatermark(w, [], until)).toBe(w);
    expect(advanceWatermark(w, [{ at: T('2026-11-01T00:00:00Z'), id: id(1) }], until)).toBe(w);
    expect(
      advanceWatermark(EMPTY_WATERMARK, [{ at: T('2026-11-01T00:00:00Z'), id: id(1) }], until),
    ).toEqual({
      at: T('2026-11-01T00:00:00Z'),
      id: id(1),
    });
  });

  it('a short page means caught up', () => {
    expect(pageIsLast(10, 100)).toBe(true);
    expect(pageIsLast(100, 100)).toBe(false);
  });

  it('re-running pages from the same watermark gives the same rows (idempotent)', () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      at: T(`2026-12-01T00:00:${String(i % 5).padStart(2, '0')}Z`),
      id: id(i),
    }));
    const until = T('2026-12-02T00:00:00Z');
    const run = () => {
      let w = EMPTY_WATERMARK;
      const seen: string[] = [];
      for (;;) {
        const page = rows
          .filter((r) => inWindow(w, until, r.at, r.id))
          .sort((a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id))
          .slice(0, 7);
        seen.push(...page.map((r) => r.id));
        w = advanceWatermark(w, page, until);
        if (pageIsLast(page.length, 7)) break;
      }
      return seen;
    };
    const a = run();
    expect(a).toHaveLength(25);
    expect(new Set(a).size).toBe(25);
    expect(run()).toEqual(a);
  });
});

describe('schedule and retries', () => {
  it('daily runs at 02:00 IST', () => {
    expect(nextScheduledRun('daily', T('2026-12-31T10:00:00Z')).toISOString()).toBe(
      '2026-12-31T20:30:00.000Z',
    );
    expect(nextScheduledRun('daily', T('2026-12-31T20:30:00Z')).toISOString()).toBe(
      '2027-01-01T20:30:00.000Z',
    );
    expect(nextScheduledRun('daily', T('2026-12-31T20:00:00Z')).toISOString()).toBe(
      '2026-12-31T20:30:00.000Z',
    );
  });
  it('hourly runs at ten past', () => {
    expect(nextScheduledRun('hourly', T('2026-12-31T10:05:00Z')).toISOString()).toBe(
      '2026-12-31T10:10:00.000Z',
    );
    expect(nextScheduledRun('hourly', T('2026-12-31T10:10:00Z')).toISOString()).toBe(
      '2026-12-31T11:10:00.000Z',
    );
  });
  it('backs off 5, 15, 45 minutes, capped at 6 hours', () => {
    expect(exportRetryDelayMs(1)).toBe(5 * 60_000);
    expect(exportRetryDelayMs(2)).toBe(15 * 60_000);
    expect(exportRetryDelayMs(3)).toBe(45 * 60_000);
    expect(exportRetryDelayMs(20)).toBe(6 * 3_600_000);
  });
  it('a retry is never later than the next regular run', () => {
    const now = T('2026-12-31T10:09:00Z');
    expect(nextRunAfterFailure('hourly', 5, now).toISOString()).toBe('2026-12-31T10:10:00.000Z');
    expect(nextRunAfterFailure('daily', 1, now).toISOString()).toBe('2026-12-31T10:14:00.000Z');
  });
  it('alerts after three failures in a row', () => {
    expect(shouldAlertExport(2)).toBe(false);
    expect(shouldAlertExport(3)).toBe(true);
  });
});

describe('destination input', () => {
  it('cleans an S3 config', () => {
    expect(
      parseS3Config({ bucket: ' Chaico-Data ', prefix: '/exports/', region: 'ap-south-1' }),
    ).toEqual({
      bucket: 'chaico-data',
      prefix: 'exports',
      region: 'ap-south-1',
      endpoint: null,
      format: 'parquet',
    });
    expect(
      parseS3Config({
        bucket: 'b-1x',
        region: 'auto',
        endpoint: 'https://abc.r2.cloudflarestorage.com/',
        format: 'ndjson',
      }),
    ).toMatchObject({
      prefix: 'nudgely',
      endpoint: 'https://abc.r2.cloudflarestorage.com',
      format: 'ndjson',
    });
  });
  it('refuses bad S3 input', () => {
    expect(() => parseS3Config({ bucket: 's3://x/y', region: 'ap-south-1' })).toThrow(
      WarehouseInputError,
    );
    expect(() =>
      parseS3Config({ bucket: 'okay-bucket', prefix: '../etc', region: 'ap-south-1' }),
    ).toThrow(/folder/);
    expect(() => parseS3Config({ bucket: 'okay-bucket', region: 'auto' })).toThrow(/endpoint/);
    expect(() =>
      parseS3Config({ bucket: 'okay-bucket', region: 'auto', endpoint: 'http://x.example.com' }),
    ).toThrow(/https/);
    expect(() =>
      parseS3Config({ bucket: 'okay-bucket', region: 'auto', endpoint: 'https://localhost' }),
    ).toThrow(/public/);
    expect(() => parseS3Config({ bucket: 'okay-bucket', region: 'mars' })).toThrow(/region/);
  });
  it('cleans a BigQuery config', () => {
    expect(
      parseBigQueryConfig({
        projectId: 'chaico-data-1',
        dataset: 'nudgely',
        location: 'asia-south1',
      }),
    ).toEqual({
      projectId: 'chaico-data-1',
      dataset: 'nudgely',
      location: 'asia-south1',
    });
    expect(() =>
      parseBigQueryConfig({ projectId: 'My Project', dataset: 'x', location: 'asia-south1' }),
    ).toThrow(/project id/);
    expect(() =>
      parseBigQueryConfig({ projectId: 'chaico-data', dataset: 'a-b', location: 'asia-south1' }),
    ).toThrow(/dataset/);
    expect(() =>
      parseBigQueryConfig({ projectId: 'chaico-data', dataset: 'ab', location: 'moon' }),
    ).toThrow(/location/);
  });
  it('knows the India regions', () => {
    expect(isIndiaRegion('s3', 'ap-south-1')).toBe(true);
    expect(isIndiaRegion('s3', 'us-east-1')).toBe(false);
    expect(isIndiaRegion('bigquery', 'asia-south2')).toBe(true);
  });
  it('checks keys', () => {
    expect(
      parseS3Credentials('AKIAIOSFODNN7EXAMPLE', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY'),
    ).toEqual({
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    });
    expect(() => parseS3Credentials('short', 'x')).toThrow(WarehouseInputError);
    const sa = parseServiceAccountKey(
      JSON.stringify({
        type: 'service_account',
        project_id: 'p',
        client_email: 'nudgely@chaico.iam.gserviceaccount.com',
        private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
        private_key_id: 'drop-me',
      }),
    );
    expect(sa).toEqual({
      client_email: 'nudgely@chaico.iam.gserviceaccount.com',
      private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n',
      project_id: 'p',
    });
    expect(() => parseServiceAccountKey('{nope')).toThrow(/whole key file/);
    expect(() => parseServiceAccountKey({ type: 'authorized_user' })).toThrow(/service_account/);
    expect(() =>
      parseServiceAccountKey({
        type: 'service_account',
        client_email: 'a@b.iam.gserviceaccount.com',
        private_key: '-----BEGIN PRIVATE KEY-----',
        token_uri: 'https://evil.example.com/token',
      }),
    ).toThrow(/token/);
  });
  it('writes a bucket-scoped policy', () => {
    const p = JSON.parse(s3IamPolicy('chaico-data', 'nudgely/'));
    expect(p.Statement).toHaveLength(1);
    expect(p.Statement[0].Action).toEqual(['s3:PutObject', 's3:AbortMultipartUpload']);
    expect(p.Statement[0].Resource).toEqual(['arn:aws:s3:::chaico-data/nudgely/*']);
  });
});

describe('files and rows', () => {
  it('object keys come from the page start, partitioned by the IST date of the first row', () => {
    const k = exportObjectKey({
      prefix: 'nudgely',
      table: 'messages',
      after: { at: T('2026-12-31T20:25:00Z'), id: '0193f000-0000-7000-8000-00000000abcd' },
      firstAt: T('2026-12-31T20:26:00Z'),
      format: 'parquet',
    });
    expect(k).toBe('nudgely/messages/dt=2027-01-01/20261231T202500Z_00000000abcd.parquet');
    expect(
      exportObjectKey({
        prefix: '',
        table: 'orders',
        after: EMPTY_WATERMARK,
        firstAt: T('2025-01-01T00:00:00Z'),
        format: 'ndjson',
      }),
    ).toBe('orders/dt=2025-01-01/19700101T000000Z_000000000000.ndjson');
  });

  const hash = (v: string) => `h(${v})`;
  const contact = {
    id: id(1),
    first_name: 'Asha',
    last_name: 'Rao',
    phone: '+919812345678',
    email: ' Asha@Example.com ',
    city: 'Pune',
    tags: ['vip'],
    total_spent: '1499.50',
    total_orders: 3,
    erased: false,
    updated_at: T('2026-12-01T00:00:00Z'),
  };

  it('hashes personal data unless the brand includes it', () => {
    const t = WAREHOUSE_TABLES.contacts;
    const off = toExportRow(t, contact, { includePii: false, hash });
    expect(off).toMatchObject({
      first_name: null,
      phone: null,
      email: null,
      city: null,
      phone_hash: 'h(+919812345678)',
      email_hash: 'h(asha@example.com)',
      tags: '["vip"]',
      total_spent: 1499.5,
      erased: false,
      updated_at: '2026-12-01T00:00:00.000Z',
    });
    const on = toExportRow(t, contact, { includePii: true, hash });
    expect(on).toMatchObject({
      first_name: 'Asha',
      phone: '+919812345678',
      city: 'Pune',
      phone_hash: 'h(+919812345678)',
    });
    expect(Object.keys(on)).toEqual(t.columns.map((c) => c.name));
  });

  it('erased contacts become tombstones', () => {
    const row = toExportRow(
      WAREHOUSE_TABLES.contacts,
      { ...contact, erased: true, erased_at: T('2026-12-02T00:00:00Z') },
      { includePii: true, hash },
    );
    expect(row).toMatchObject({
      first_name: null,
      phone: null,
      email: null,
      phone_hash: null,
      email_hash: null,
      erased: true,
    });
  });

  it('only contacts carry personal columns', () => {
    for (const n of WAREHOUSE_TABLE_NAMES) {
      if (n === 'contacts') continue;
      expect(WAREHOUSE_TABLES[n].columns.filter((c) => c.pii)).toEqual([]);
      expect(WAREHOUSE_TABLES[n].columns.map((c) => c.name)).not.toContain('phone');
    }
    for (const n of WAREHOUSE_TABLE_NAMES) {
      const t = WAREHOUSE_TABLES[n];
      expect(t.columns.map((c) => c.name)).toContain(t.key);
    }
  });

  it('writes newline-delimited JSON', () => {
    expect(toNdjson([{ a: 1 }, { a: null }])).toBe('{"a":1}\n{"a":null}\n');
    expect(toNdjson([])).toBe('');
  });
});

import { WAREHOUSE_ALERT_AFTER, parseAlertAfterFailures } from './index';

describe('data export alert threshold (migration 112)', () => {
  it('takes whole numbers from 1 to 10, default 3', () => {
    expect(WAREHOUSE_ALERT_AFTER.default).toBe(3);
    expect(parseAlertAfterFailures('1')).toBe(1);
    expect(parseAlertAfterFailures(10)).toBe(10);
    expect(parseAlertAfterFailures(' 5 ')).toBe(5);
    for (const bad of ['0', '11', '2.5', '', 'three', null, undefined, -1])
      expect(parseAlertAfterFailures(bad)).toBeNull();
  });
});

describe('shouldAlertExport with the export setting', () => {
  it('uses the per-export threshold, falling back to 3', () => {
    expect(shouldAlertExport(1, 1)).toBe(true);
    expect(shouldAlertExport(4, 5)).toBe(false);
    expect(shouldAlertExport(5, 5)).toBe(true);
    expect(shouldAlertExport(3, 99)).toBe(true);
  });
});

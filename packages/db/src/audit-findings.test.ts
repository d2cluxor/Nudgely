import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addFindingNote,
  cleanFinding,
  createPool,
  exportEvidence,
  findingsSummary,
  getFinding,
  listFindings,
  saveFinding,
  setStaff,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe('finding form checks', () => {
  const base = { title: 'Old TLS on status page', source: 'pentest', severity: 'medium', description: 'TLS 1.0 still offered.' };
  it('accepts a minimal finding and normalises it', () => {
    expect(cleanFinding(base)).toMatchObject({ status: 'open', dueOn: null, evidenceUrl: '', ownerStaff: '' });
  });
  it('refuses bad input with plain reasons', () => {
    expect(() => cleanFinding({ ...base, title: 'x' })).toThrow(/title/);
    expect(() => cleanFinding({ ...base, source: 'rumour' })).toThrow(/came from/);
    expect(() => cleanFinding({ ...base, severity: 'huge' })).toThrow(/severity/);
    expect(() => cleanFinding({ ...base, status: 'resolved' })).toThrow(/fix it/);
    expect(() => cleanFinding({ ...base, status: 'risk_accepted' })).toThrow(/risk is accepted/);
    expect(() => cleanFinding({ ...base, evidenceUrl: 'http://x.test' })).toThrow(/https/);
    expect(() => cleanFinding({ ...base, dueOn: '27/12/2026' })).toThrow(/due date/);
  });
});

describe.skipIf(!url)('audit findings against Postgres', () => {
  const pool = createPool(url ?? '');
  const run = randomUUID().slice(0, 8);
  const u = Object.fromEntries(
    (['owner', 'dev', 'sales', 'brand'] as const).map((k) => [k, { id: randomUUID(), email: `fnd-${k}-${run}@example.test` }]),
  ) as Record<'owner' | 'dev' | 'sales' | 'brand', { id: string; email: string }>;
  let devStaffId = '';

  beforeAll(async () => {
    for (const x of Object.values(u)) await pool.query('insert into users (id, email, email_verified) values ($1, $2, true)', [x.id, x.email]);
    await pool.query(`insert into admin_users (user_id, level) values ($1, 'owner')`, [u.owner.id]);
    devStaffId = await setStaff(pool, u.owner.id, u.dev.email, 'developer');
    await setStaff(pool, u.owner.id, u.sales.email, 'sales');
  });
  afterAll(() => pool.end());

  it('tracks a finding from open to checked, with history, due dates and the audit log', async () => {
    const id = await saveFinding(pool, u.dev.id, null, {
      title: `Admin page lacks rate limit ${run}`,
      source: 'pentest',
      sourceRef: 'PT-2027-Q1',
      control: 'ISO A.8.5',
      severity: 'high',
      description: 'The console sign-in page allowed unlimited tries.',
      ownerStaff: devStaffId,
    });
    let f = (await getFinding(pool, u.dev.id, id))!;
    expect(f.ref).toMatch(/^FND-\d{4}-\d{3}$/);
    expect(f).toMatchObject({ status: 'open', severity: 'high', owner: u.dev.email, overdue: false });
    // High severity: due in 30 days by default.
    const days = Math.round((Date.parse(f.dueOn) - Date.now()) / 86_400_000);
    expect(days).toBeGreaterThanOrEqual(28);
    expect(days).toBeLessThanOrEqual(31);

    await addFindingNote(pool, u.dev.id, id, 'Fix in review.');
    await saveFinding(pool, u.dev.id, id, {
      ...f,
      status: 'resolved',
      remediation: 'Rate limit added (D1).',
      evidenceUrl: 'https://example.test/pr/1',
      ownerStaff: devStaffId,
    });
    await saveFinding(pool, u.owner.id, id, {
      ...f,
      status: 'verified',
      remediation: 'Rate limit added (D1).',
      ownerStaff: devStaffId,
    });
    f = (await getFinding(pool, u.owner.id, id))!;
    expect(f.status).toBe('verified');
    expect(f.closedAt).toBeTruthy();
    expect(f.updates!.map((x) => x.note)).toEqual([
      'Finding recorded.',
      'Fix in review.',
      'Status changed from open to resolved.',
      'Status changed from resolved to verified.',
    ]);
    const log = await pool.query(`select action from platform_audit_logs where target_id = $1 order by occurred_at`, [id]);
    expect(log.rows.map((r) => r.action)).toEqual(['audit.finding_created', 'audit.finding_note', 'audit.finding_updated', 'audit.finding_updated']);
  });

  it('counts open, overdue and accepted risks, and exports CSV for the owner only', async () => {
    const past = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
    await saveFinding(pool, u.dev.id, null, { title: `Overdue patch ${run}`, source: 'vulnerability_scan', severity: 'critical', description: 'Outdated library.', dueOn: past });
    await saveFinding(pool, u.dev.id, null, {
      title: `Accepted ${run}`,
      source: 'internal_audit',
      severity: 'low',
      description: 'Logo served over a CDN.',
      status: 'risk_accepted',
      riskAcceptance: 'Low impact; agreed by the owner.',
    });
    const s = await findingsSummary(pool, u.dev.id);
    expect(s.overdue).toBeGreaterThanOrEqual(1);
    expect(s.openHigh).toBeGreaterThanOrEqual(1);
    expect(s.riskAccepted).toBeGreaterThanOrEqual(1);
    const list = await listFindings(pool, u.dev.id);
    expect(list.find((x) => x.title === `Overdue patch ${run}`)!.overdue).toBe(true);
    const today = new Date().toISOString().slice(0, 10);
    const csv = await exportEvidence(pool, u.owner.id, 'findings', '2026-01-01', today);
    expect(csv.csv.split('\n')[0]).toBe('ref,title,source,source_ref,control,severity,status,owner,due_on,created_at,closed_at,remediation,risk_acceptance,evidence_url');
    expect(csv.csv).toContain(`Overdue patch ${run}`);
    await expect(exportEvidence(pool, u.dev.id, 'findings', '2026-01-01', today)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('refuses sales staff and brand users, and owners that are not staff', async () => {
    await expect(listFindings(pool, u.sales.id)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(listFindings(pool, u.brand.id)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      saveFinding(pool, u.dev.id, null, { title: 'Bad owner', source: 'other', severity: 'low', description: 'x y z', ownerStaff: randomUUID() }),
    ).rejects.toMatchObject({ code: 'invalid' });
  });
});

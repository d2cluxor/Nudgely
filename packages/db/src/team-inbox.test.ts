import { randomBytes, randomUUID } from 'node:crypto';
import { LocalKeyProvider } from '@nudgely/crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  IdentityHasher,
  TeamInboxError,
  addConversationNote,
  addSandboxWhatsApp,
  assignConversation,
  contactTimeline,
  createPool,
  createWorkspace,
  deleteConversationNote,
  deleteSavedReply,
  listConversations,
  listInboxMembers,
  listSavedReplies,
  processInboundMessage,
  saveInboxSettings,
  saveSavedReply,
  sendAgentReply,
  setConversationClosed,
  setInboxAvailability,
  teamInboxReport,
  upsertContact,
  type Membership,
} from './index';

const url = process.env.DATABASE_URL_TEST;

describe.skipIf(!url)('Team inbox against Postgres', () => {
  const pool = createPool(url ?? '');
  const hasher = new IdentityHasher(new LocalKeyProvider(randomBytes(32).toString('base64')));
  const run = randomUUID().slice(0, 8);
  const owner = { id: randomUUID(), email: `ti-owner-${run}@example.test` };
  const agentA = { id: randomUUID(), email: `ti-a-${run}@example.test`, name: 'Priya' };
  const agentB = { id: randomUUID(), email: `ti-b-${run}@example.test`, name: 'Kabir' };
  const analyst = { id: randomUUID(), email: `ti-an-${run}@example.test` };
  let ws: Membership;
  let accountId = '';
  const tail = String(Date.now()).slice(-7);
  const phones = [`+91981${tail}`, `+91982${tail}`, `+91983${tail}`];
  const ids: string[] = [];
  const as = (u: { id: string }, role: Membership['role']) => ({ workspaceId: ws.workspaceId, userId: u.id, role });
  const own = () => as(owner, 'owner');
  const inbound = (from: string, text: string, at = new Date()) =>
    processInboundMessage(pool, ws.workspaceId, { channelAccountId: accountId, providerMessageId: `wamid.${randomUUID()}`, from, type: 'text', text, receivedAt: at });

  beforeAll(async () => {
    await pool.query('insert into users (id, email, name) values ($1, $2, null), ($3, $4, $5), ($6, $7, $8), ($9, $10, null)', [
      owner.id, owner.email, agentA.id, agentA.email, agentA.name, agentB.id, agentB.email, agentB.name, analyst.id, analyst.email,
    ]);
    ws = await createWorkspace(pool, owner.id, { name: 'Team Inbox Co', slug: `ti-${run}` });
    await pool.query(
      `insert into workspace_members (workspace_id, user_id, role) values ($1, $2, 'support'), ($1, $3, 'support'), ($1, $4, 'analyst')`,
      [ws.workspaceId, agentA.id, agentB.id, analyst.id],
    );
    accountId = (await addSandboxWhatsApp(pool, own())).id;
    for (const [i, p] of phones.entries())
      ids.push((await upsertContact(pool, hasher, own(), { firstName: ['Asha', 'Ravi', 'Meera'][i]!, phone: p, source: 'manual' })).contactId);
  });
  afterAll(async () => {
    await pool.end();
  });

  it('round-robins new chats to available teammates and keeps the owner on the next message', async () => {
    await saveInboxSettings(pool, own(), { autoAssign: true, firstReplyMinutes: 10 });
    // The owner is away, so only Priya and Kabir take chats.
    await setInboxAvailability(pool, own(), false);
    await inbound(phones[0]!, 'Where is my order?', new Date(Date.now() - 30 * 60_000));
    await inbound(phones[1]!, 'Do you ship to Pune?', new Date(Date.now() - 2 * 60_000));
    const rows = await listConversations(pool, own());
    const by = Object.fromEntries(rows.map((r) => [r.name, r]));
    const owners = [by.Asha!.assignee?.name, by.Ravi!.assignee?.name].sort();
    expect(owners).toEqual(['Kabir', 'Priya']);
    // Asha has waited 30 minutes against a 10-minute target: overdue. Ravi only 2.
    expect(by.Asha).toMatchObject({ overdue: true, closed: false });
    expect(by.Asha!.waitingSince).not.toBeNull();
    expect(by.Ravi!.overdue).toBe(false);
    expect((await listConversations(pool, own(), { filter: 'overdue' })).map((r) => r.name)).toEqual(['Asha']);
    // A second message from Asha stays with the same teammate.
    const ashaOwner = by.Asha!.assignee!.userId;
    await inbound(phones[0]!, 'Hello?');
    expect((await listConversations(pool, own())).find((r) => r.name === 'Asha')!.assignee!.userId).toBe(ashaOwner);
    // "Mine" for that teammate.
    expect((await listConversations(pool, as({ id: ashaOwner }, 'support'), { filter: 'mine' })).map((r) => r.name)).toEqual(['Asha']);
    const members = await listInboxMembers(pool, own());
    expect(members.map((m) => m.name).sort()).toEqual(['Kabir', 'Priya', `ti-owner-${run}`]);
    expect(members.find((m) => m.userId === owner.id)!.available).toBe(false);
  });

  it('assigns by hand, closes and reopens on the next message', async () => {
    await assignConversation(pool, own(), ids[0]!, agentB.id);
    expect((await listConversations(pool, own())).find((r) => r.name === 'Asha')!.assignee?.name).toBe('Kabir');
    await expect(assignConversation(pool, own(), ids[0]!, analyst.id)).rejects.toBeInstanceOf(TeamInboxError);
    await expect(assignConversation(pool, as(analyst, 'analyst'), ids[0]!, agentA.id)).rejects.toThrow();
    // Reply, then close: it leaves "waiting" and shows under "closed".
    await sendAgentReply(pool, as(agentB, 'support'), ids[0]!, 'It ships today.');
    expect((await listConversations(pool, own(), { filter: 'waiting' })).map((r) => r.name)).toEqual(['Ravi']);
    await setConversationClosed(pool, as(agentB, 'support'), ids[0]!, true);
    expect((await listConversations(pool, own(), { filter: 'closed' })).map((r) => r.name)).toEqual(['Asha']);
    expect((await listConversations(pool, as(agentB, 'support'), { filter: 'mine' })).map((r) => r.name)).not.toContain('Asha');
    await new Promise((r) => setTimeout(r, 5));
    await inbound(phones[0]!, 'One more thing');
    const asha = (await listConversations(pool, own())).find((r) => r.name === 'Asha')!;
    expect(asha.closed).toBe(false);
    expect(asha.assignee?.name).toBe('Kabir');
    // Unassign.
    await assignConversation(pool, own(), ids[1]!, null);
    expect((await listConversations(pool, own(), { filter: 'unassigned' })).map((r) => r.name)).toEqual(['Ravi']);
  });

  it('keeps internal notes in the chat; only the author or an admin deletes them', async () => {
    const { id } = await addConversationNote(pool, as(agentA, 'support'), ids[0]!, '  Customer is a VIP, offer free shipping  ');
    const tl = await contactTimeline(pool, own(), ids[0]!);
    const note = tl.items.find((i) => i.kind === 'note');
    expect(note).toMatchObject({ kind: 'note', body: 'Customer is a VIP, offer free shipping', author: 'Priya' });
    await expect(addConversationNote(pool, as(agentA, 'support'), ids[0]!, '   ')).rejects.toMatchObject({ code: 'invalid' });
    await expect(deleteConversationNote(pool, as(agentB, 'support'), id)).rejects.toMatchObject({ code: 'invalid' });
    await deleteConversationNote(pool, own(), id);
    expect((await contactTimeline(pool, own(), ids[0]!)).items.some((i) => i.kind === 'note')).toBe(false);
  });

  it('manages saved replies with unique shortcuts', async () => {
    const { id } = await saveSavedReply(pool, as(agentA, 'support'), { shortcut: '/Shipping', title: 'Shipping time', body: 'Hi {{first_name}}, orders ship in 2 days.' });
    await expect(saveSavedReply(pool, own(), { shortcut: 'shipping', title: 'Again', body: 'x' })).rejects.toMatchObject({ code: 'taken' });
    await expect(saveSavedReply(pool, own(), { shortcut: 'bad shortcut!', title: 'x', body: 'x' })).rejects.toMatchObject({ code: 'invalid' });
    await saveSavedReply(pool, own(), { id, shortcut: 'shipping', title: 'Shipping', body: 'Orders ship in 2 days.' });
    expect(await listSavedReplies(pool, own())).toMatchObject([{ shortcut: 'shipping', title: 'Shipping', body: 'Orders ship in 2 days.' }]);
    await expect(saveSavedReply(pool, as(analyst, 'analyst'), { shortcut: 'x', title: 'x', body: 'x' })).rejects.toThrow();
    await deleteSavedReply(pool, own(), id);
    expect(await listSavedReplies(pool, own())).toEqual([]);
  });

  it('reports replies, first-reply times and what is waiting now', async () => {
    const report = await teamInboxReport(pool, own(), { days: 7 });
    expect(report.targetMinutes).toBe(10);
    const kabir = report.members.find((m) => m.name === 'Kabir')!;
    expect(kabir).toMatchObject({ replies: 1, chatsReplied: 1, closed: 1 });
    // Asha's first unanswered message was 30 minutes before Kabir's reply: outside the target.
    expect(kabir.medianFirstReplyMinutes).toBeGreaterThanOrEqual(29);
    expect(kabir.withinTarget).toBe(0);
    expect(report.now.waiting).toBe(2);
    expect(report.now.unassigned).toBe(1);
    // Analysts see the report (no chat access needed); developers too, but not chats.
    expect((await teamInboxReport(pool, as(analyst, 'analyst'))).members).toHaveLength(3);
    // Settings need workspace.settings.edit.
    await expect(saveInboxSettings(pool, as(agentA, 'support'), { autoAssign: false, firstReplyMinutes: 5 })).rejects.toThrow();
  });
});

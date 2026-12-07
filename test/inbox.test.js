// Inbox feature, without a Mac: a JSON file stands in for Reminders and for Apple Mail.  node --test test/
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ars-mail-'));
process.env.REMINDERS_FAKE_FILE = path.join(dir, 'reminders.json');
process.env.STATE_DIR = path.join(dir, 'state');
process.env.PMSET_LOG_FILE = path.join(dir, 'pmset.log');
process.env.REMINDERS_NO_STDIO = '1';
process.env.DEFAULT_LIST = 'Claude';
process.env.INBOX_ENABLED = 'true';
process.env.SYNC_INTERVAL_MINUTES = '0';
const srv = require('../server/index.js');
const inbox = require('../server/inbox.js');
const tool = (n) => srv.TOOLS.find(t => t.name === n);
const FILE = process.env.REMINDERS_FAKE_FILE;
const db = () => JSON.parse(fs.readFileSync(FILE, 'utf8'));
const put = (d) => fs.writeFileSync(FILE, JSON.stringify(d));
const today = (() => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; })();
const ago = (h) => new Date(Date.now() - h * 3600000).toISOString();
const sync = (items, last) => srv.syncChecklist({ day: today, list: 'Claude', items, last_synced: last || {}, check_mail_now: true });

const msg = (id, sender, subject, extra) => ({ account: 'Google', messageId: id, sender, subject, dateReceived: ago(2), read: false, replied: false, bulk: false, ...extra });
function fresh() {
  put({ seq: 0, lists: { Claude: [] }, mail: { running: true, me: ['graham@example.com'],
    inbox: [
      msg('a1@x', 'Maya Ortiz <maya@example.org>', 'Saturday plans'),
      msg('n1@x', 'Weekly Digest <digest@news.example>', 'This week', { bulk: true }),
      msg('r1@x', 'Shop <no-reply@shop.example>', 'Your order'),
      msg('u1@x', 'Stranger <stranger@example.net>', 'Quick question'),
      msg('s1@x', 'Graham <graham@example.com>', 'Note to self'),
      msg('o1@x', 'Old Friend <old@example.org>', 'Long ago', { read: true }),
    ],
    sent: [{ to: ['maya@example.org', 'old@example.org'], subject: 'Hi', dateSent: ago(24 * 20) }] } });
  fs.rmSync(process.env.STATE_DIR, { recursive: true, force: true });
}
const mail = (fn) => { const d = db(); fn(d.mail); put(d); };

test('unread mail from someone you write to becomes a reminder and a checklist item', async () => {
  fresh();
  const r = await sync([]);
  assert.deepEqual(r.items.map(i => i.text), ['Reply to Maya Ortiz: Saturday plans']);
  assert.equal(r.items[0].source, 'mail');
  const rem = db().lists.Claude;
  assert.equal(rem.length, 1);
  assert.equal(rem[0].body, 'message://%3ca1%40x%3e');           // opens the mail in Apple Mail
  assert.equal(r.mail.added, 1);
  const again = await sync(r.items, r.last_synced);               // nothing new the second time
  assert.equal(again.summary, 'Already in sync');
  assert.equal(db().lists.Claude.length, 1);
});

test('replying in Apple Mail ticks the item and the reminder', async () => {
  fresh();
  let r = await sync([]);
  mail(m => { m.inbox[0].replied = true; });
  r = await sync(r.items, r.last_synced);
  assert.equal(r.items[0].done, true);
  assert.equal(db().lists.Claude[0].completed, true);
  assert.ok(r.actions.some(a => /you replied/.test(a)));
});

test('a reply sent from another app (found in Sent) counts too', async () => {
  fresh();
  let r = await sync([]);
  mail(m => { m.sent.push({ to: ['Maya Ortiz <maya@example.org>'], subject: 'Re: Saturday plans', dateSent: new Date().toISOString() }); });
  r = await sync(r.items, r.last_synced);
  assert.equal(r.items[0].done, true);
});

test('archiving or deleting the mail ticks it', async () => {
  fresh();
  let r = await sync([]);
  mail(m => { m.inbox = m.inbox.filter(x => x.messageId !== 'a1@x'); });
  r = await sync(r.items, r.last_synced);
  assert.equal(r.items[0].done, true);
  assert.ok(r.actions.some(a => /no longer in your inbox/.test(a)));
});

test('ticked on the phone: stays done and is not added again on a new checklist', async () => {
  fresh();
  let r = await sync([]);
  await tool('set_reminder_completed').run({ id: r.items[0].reminder_id, completed: true });
  r = await sync(r.items, r.last_synced);
  assert.equal(r.items[0].done, true);
  const next = await sync([]);                                    // a fresh checklist (next day's page)
  assert.equal(next.items.length, 0);
  assert.equal(db().lists.Claude.length, 1);
});

test('still waiting: comes back on a fresh checklist, linked to the same reminder', async () => {
  fresh();
  const r = await sync([]);
  const next = await sync([{ key: 'c0', text: 'Water plants' }]);
  assert.ok(next.items.some(i => i.source === 'mail' && i.reminder_id === r.items[0].reminder_id));
  assert.equal(db().lists.Claude.filter(x => /Maya/.test(x.name)).length, 1);
});

test('replied overnight while not on the checklist: the reminder still gets ticked', async () => {
  fresh();
  await sync([]);
  // the next checklist doesn't carry the item yet, and the reply happened in between
  mail(m => { m.inbox[0].replied = true; });
  const r = await sync([{ key: 'c0', text: 'Water plants' }]);
  assert.ok(!r.items.some(i => i.source === 'mail'));
  assert.equal(db().lists.Claude.find(x => /Maya/.test(x.name)).completed, true);
});

test('deleting the reminder stops following that mail', async () => {
  fresh();
  let r = await sync([]);
  await tool('delete_reminder').run({ id: r.items[0].reminder_id });
  r = await sync(r.items, r.last_synced);
  assert.equal(r.items.length, 0);
  r = await sync([]);
  assert.equal(r.items.length, 0);
  assert.equal(srv._state.loadMail().tracked['a1@x'].closed, 'removed');
});

test('a second message in the same conversation does not add a second reminder', async () => {
  fresh();
  let r = await sync([]);
  mail(m => { m.inbox.push(msg('a2@x', 'Maya Ortiz <maya@example.org>', 'RE: Saturday plans')); });
  r = await sync(r.items, r.last_synced);
  assert.equal(r.items.filter(i => i.source === 'mail').length, 1);
});

test('Mail closed: reminders still sync and the result says why mail was skipped', async () => {
  fresh();
  mail(m => { m.running = false; });
  const r = await sync([{ key: 'c0', text: 'Water plants' }]);
  assert.equal(db().lists.Claude.length, 1);
  assert.match(r.mail.note, /Mail is closed/);
});

test('inbox_needs_reply lists without adding anything', async () => {
  fresh();
  const out = await tool('inbox_needs_reply').run({});
  assert.deepEqual(out.needs_reply.map(x => x.address), ['maya@example.org']);
  assert.equal(db().lists.Claude.length, 0);
});

test('a long gap between syncs is explained', async () => {
  fresh();
  await sync([]);
  const runs = path.join(process.env.STATE_DIR, 'runs.json');
  const from = Date.now() - 10 * 3600000;
  fs.writeFileSync(runs, JSON.stringify({ last_sync_at: new Date(from).toISOString() }));
  const f = (t) => { const d = new Date(t), p = n => String(n).padStart(2, '0'); const o = -d.getTimezoneOffset(), s = o >= 0 ? '+' : '-';
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())} ${s}${p(Math.floor(Math.abs(o) / 60))}${p(Math.abs(o) % 60)}`; };
  fs.writeFileSync(process.env.PMSET_LOG_FILE, `${f(from + 600000)} Sleep               \tEntering Sleep state due to 'Idle Sleep'\n${f(Date.now() - 600000)} Wake                \tWake from Deep Idle\n`);
  const r = await sync([]);
  assert.match(r.stall, /No sync from .* Your Mac was asleep for 10 hours/);
  assert.match((await tool('sync_status').run({})).last_stall, /asleep/);
});

test('helpers: subjects, senders and the reply rules', () => {
  assert.equal(inbox.normSubject('Re: FWD: [team] Lunch  plans?'), 'lunch plans?');
  assert.deepEqual(inbox.parseSender('"Ortiz, Maya" <Maya@Example.org>'), { name: 'Ortiz, Maya', address: 'maya@example.org' });
  assert.deepEqual(inbox.parseSender('bob@example.org'), { name: '', address: 'bob@example.org' });
  const msgs = [{ messageId: '1', sender: 'A <a@x.org>', read: true }, { messageId: '2', sender: 'B <b@x.org>', read: false }];
  const known = new Set(['a@x.org']);
  assert.equal(inbox.needsReply(msgs, { rule: 'unread-known', known }).length, 0);
  assert.equal(inbox.needsReply(msgs, { rule: 'unreplied-known', known }).length, 1);
  assert.equal(inbox.needsReply(msgs, { rule: 'unreplied-any', known }).length, 2);
  assert.ok(inbox.isAutomatic('noreply@x.org') && inbox.isAutomatic('notifications@github.com') && !inbox.isAutomatic('maya@x.org'));
  const g = inbox.explainGap(Date.parse('2026-01-01T00:00:00Z'), Date.parse('2026-01-01T05:00:00Z'), '');
  assert.match(g.text, /Mac was awake/);
});

test('automated reminders and receipts from known senders are not "needs reply"', () => {
  const inbox = require('../server/inbox.js');
  const known = new Set(['provider@practice.example', 'sam@example.com']);
  const msgs = [
    { messageId: 'a1', sender: 'Riverside Client Portal <provider@practice.example>', subject: 'Video appointment reminder for Tuesday', read: false },
    { messageId: 'a2', sender: 'Sam Lee <sam@example.com>', subject: 'Your receipt from the hardware store', read: false },
    { messageId: 'a3', sender: 'Sam Lee <sam@example.com>', subject: 'Saturday plans?', read: false },
  ];
  const out = inbox.needsReply(msgs, { rule: 'unread-known', known });
  assert.deepEqual(out.map(m => m.messageId), ['a3']);
});

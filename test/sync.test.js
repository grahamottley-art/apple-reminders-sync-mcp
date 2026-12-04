// Runs without a Mac: a JSON file stands in for the Reminders app.  node --test test/
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ars-'));
process.env.REMINDERS_FAKE_FILE = path.join(dir, 'reminders.json');
process.env.STATE_DIR = path.join(dir, 'state');
process.env.REMINDERS_NO_STDIO = '1';
process.env.DEFAULT_LIST = 'Claude';
const srv = require('../server/index.js');
const tool = (n) => srv.TOOLS.find(t => t.name === n);
const db = () => JSON.parse(fs.readFileSync(process.env.REMINDERS_FAKE_FILE, 'utf8'));
const today = (() => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; })();

test('sync creates the list and its reminders, then is idempotent', async () => {
  const items = [{ key: 'a', text: 'Call Sam' }, { key: 'b', text: 'Draft report', done: true }];
  const r1 = await srv.syncChecklist({ day: today, list: 'Errands', items, last_synced: {} });
  assert.equal(db().lists.Errands.length, 2);
  assert.ok(db().lists.Errands.find(x => x.name === 'Draft report').completed);
  const r2 = await srv.syncChecklist({ day: today, list: 'Errands', items: r1.items, last_synced: r1.last_synced });
  assert.equal(r2.summary, 'Already in sync');
  assert.equal(db().lists.Errands.length, 2);
});

test('a tick on the phone wins; a later untick on the checklist wins', async () => {
  let r = await srv.syncChecklist({ day: today, list: 'Two', items: [{ key: 'a', text: 'Water plants' }], last_synced: {} });
  const id = r.items[0].reminder_id;
  await tool('set_reminder_completed').run({ id, completed: true });           // ticked on iPhone
  r = await srv.syncChecklist({ day: today, list: 'Two', items: r.items, last_synced: r.last_synced });
  assert.equal(r.items[0].done, true);
  r.items[0].done = false;                                                     // unticked in Claude
  r = await srv.syncChecklist({ day: today, list: 'Two', items: r.items, last_synced: r.last_synced });
  assert.equal(db().lists.Two[0].completed, false);
});

test('reminders added on the phone that day are imported once', async () => {
  let r = await srv.syncChecklist({ day: today, list: 'Imp', items: [{ key: 'a', text: 'One' }], last_synced: {} });
  await tool('add_reminder').run({ title: 'Added on iPhone', list: 'Imp' });
  r = await srv.syncChecklist({ day: today, list: 'Imp', items: r.items, last_synced: r.last_synced });
  assert.ok(r.items.some(i => i.text === 'Added on iPhone' && i.source === 'reminders'));
  r = await srv.syncChecklist({ day: today, list: 'Imp', items: r.items, last_synced: r.last_synced });
  assert.equal(r.items.length, 2);
});

test('a reminder deleted elsewhere leaves the checklist instead of coming back', async () => {
  let r = await srv.syncChecklist({ day: today, list: 'Del', items: [{ key: 'a', text: 'Keep me' }, { key: 'b', text: 'Delete me' }], last_synced: {} });
  const gone = r.items.find(i => i.text === 'Delete me').reminder_id;
  await tool('delete_reminder').run({ id: gone });                              // deleted on the iPhone or by another app
  r = await srv.syncChecklist({ day: today, list: 'Del', items: r.items, last_synced: r.last_synced });
  assert.deepEqual(r.items.map(i => i.text), ['Keep me']);
  assert.ok(!('b' in r.last_synced));
  assert.equal(db().lists.Del.length, 1);                                       // not recreated
  r = await srv.syncChecklist({ day: today, list: 'Del', items: r.items, last_synced: r.last_synced });
  assert.equal(r.summary, 'Already in sync');
});

test('reminders carry no visible tag, and their notes are left alone', async () => {
  let r = await srv.syncChecklist({ day: today, list: 'Clean', items: [{ key: 'a', text: 'Water plants' }], last_synced: {} });
  assert.equal(db().lists.Clean[0].body, '');
  await tool('update_reminder').run({ id: r.items[0].reminder_id, notes: 'Use the blue can' });   // a note typed on the iPhone
  r = await srv.syncChecklist({ day: today, list: 'Clean', items: r.items, last_synced: r.last_synced });
  assert.equal(r.summary, 'Already in sync');
  assert.equal(db().lists.Clean.length, 1);                                     // still linked, not re-imported
  assert.equal(db().lists.Clean[0].body, 'Use the blue can');
});

test('smart lists are refused with a clear message', async () => {
  await assert.rejects(srv.syncChecklist({ day: today, list: 'Today', items: [] }), /smart list/);
  await assert.rejects(tool('add_reminder').run({ title: 'x', list: 'Flagged' }), /smart list/);
});

test('reminders marked by version 1.0 still match (no duplicates)', async () => {
  const d = db(); d.lists.Old = [{ id: 'x-apple-reminder://OLD-1', name: 'Legacy item', body: `[daily-todo ${today} c0]`, completed: true,
    creationDate: new Date().toISOString(), modificationDate: new Date().toISOString() }];
  fs.writeFileSync(process.env.REMINDERS_FAKE_FILE, JSON.stringify(d));
  const r = await srv.syncChecklist({ day: today, list: 'Old', items: [{ key: 'c0', text: 'Legacy item' }], last_synced: {} });
  assert.equal(db().lists.Old.length, 1);
  assert.equal(r.items[0].done, true);
  assert.equal(db().lists.Old[0].body, '');                                     // old tag removed from the notes
});

test('built-in checklist: add, tick, remove, and sync with the configured list', async () => {
  let v = await tool('checklist_add').run({ items: ['Book dentist', { text: 'Pay rent', alert: '23:59' }] });
  assert.equal(v.items.length, 2);
  assert.equal(db().lists.Claude.filter(x => !x.completed).length, 2);
  v = await tool('checklist_set_done').run({ item: 'book dentist', done: true });
  assert.ok(db().lists.Claude.find(x => x.name === 'Book dentist').completed);
  const rid = db().lists.Claude.find(x => x.name === 'Pay rent').id;
  await tool('set_reminder_completed').run({ id: rid, completed: true });      // ticked on the phone
  v = await tool('checklist_get').run({});
  assert.ok(v.items.find(i => i.text === 'Pay rent').done);
  v = await tool('checklist_remove').run({ item: 'Pay rent' });
  assert.equal(v.items.length, 1);
  v = await tool('checklist_get').run({});                                     // removed item is not imported back
  assert.equal(v.items.length, 1);
});

test('a new day carries unfinished items over and drops finished ones', () => {
  const s = srv._state.rollDay({ day: '2000-01-01', items: [{ key: 'c1', text: 'Done', done: true }, { key: 'c2', text: 'Not done', done: false }], last_synced: {}, seq: 2 });
  assert.equal(s.day, today);
  assert.deepEqual(s.items.map(i => i.text), ['Not done']);
  assert.equal(s.items[0].carried_from, '2000-01-01');
});

test('several copies running at once create each reminder only once', async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ars-race-'));
  const env = { ...process.env, REMINDERS_FAKE_FILE: path.join(d, 'rem.json'), STATE_DIR: path.join(d, 'state'), DEFAULT_LIST: 'Claude', SYNC_INTERVAL_MINUTES: '0' };
  fs.writeFileSync(env.REMINDERS_FAKE_FILE, JSON.stringify({ lists: { Claude: [] }, seq: 0 }));
  const run = () => new Promise((res, rej) => { const p = spawn(process.execPath, [path.join(__dirname, 'race-child.js')], { env });
    let err = ''; p.stderr.on('data', x => { err += x; }); p.on('close', c => c === 0 ? res() : rej(new Error(err))); });
  await Promise.all([run(), run(), run(), run()]);
  const list = JSON.parse(fs.readFileSync(env.REMINDERS_FAKE_FILE, 'utf8')).lists.Claude;
  assert.equal(list.filter(r => r.name === 'Wash the dog').length, 1);
  assert.ok(!fs.existsSync(path.join(env.STATE_DIR, 'sync.lock')));
});

test('existing duplicates with the same tag are cleaned up, keeping a tick', async () => {
  const now = new Date().toISOString();
  const d = db(); d.lists.Dup = [
    { id: 'x-apple-reminder://D1', name: 'Wash the dog', body: `[checklist-sync ${today} c2]`, completed: false, creationDate: now, modificationDate: now },
    { id: 'x-apple-reminder://D2', name: 'Wash the dog', body: `[checklist-sync ${today} c2]`, completed: true, creationDate: now, modificationDate: now }];
  fs.writeFileSync(process.env.REMINDERS_FAKE_FILE, JSON.stringify(d));
  const r = await srv.syncChecklist({ day: today, list: 'Dup', items: [{ key: 'c2', text: 'Wash the dog', reminder_id: 'x-apple-reminder://D1' }], last_synced: { c2: { done: false } } });
  assert.equal(db().lists.Dup.length, 1);
  assert.equal(db().lists.Dup[0].id, 'x-apple-reminder://D1');
  assert.equal(db().lists.Dup[0].completed, true);
  assert.equal(r.items[0].done, true);
});

test('the server answers MCP initialize and tools/list over stdio', async () => {
  const env = { ...process.env }; delete env.REMINDERS_NO_STDIO;
  const p = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], { env: { ...env, SYNC_INTERVAL_MINUTES: '0' } });
  let out = '';
  p.stdout.on('data', d => { out += d; });
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  await new Promise(r => setTimeout(r, 600)); p.stdin.end();
  await new Promise(r => p.on('close', r));
  const msgs = out.trim().split('\n').map(l => JSON.parse(l));
  assert.equal(msgs[0].result.serverInfo.version, srv.VERSION);
  assert.ok(msgs[1].result.tools.some(t => t.name === 'checklist_get'));
  assert.ok(msgs[1].result.tools.every(t => !('run' in t)));
});

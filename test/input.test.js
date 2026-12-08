// Input checks added in 1.4.2 after tester feedback (issue #1). Runs without a Mac.  node --test test/
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ars-input-'));
process.env.REMINDERS_FAKE_FILE = path.join(dir, 'reminders.json');
process.env.STATE_DIR = path.join(dir, 'state');
process.env.REMINDERS_NO_STDIO = '1';
process.env.DEFAULT_LIST = 'Claude';
process.env.SYNC_INTERVAL_MINUTES = '0';
const srv = require('../server/index.js');
const tool = (n) => srv.TOOLS.find(t => t.name === n);
const db = () => JSON.parse(fs.readFileSync(process.env.REMINDERS_FAKE_FILE, 'utf8'));
const today = (() => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; })();
const count = (list) => (db().lists[list] || []).length;

test('invalid dates are refused instead of saved as 1904', async () => {
  await tool('add_reminder').run({ title: 'Setup', list: 'Dates' });
  for (const bad of ['banana', '2026-02-30T25:00', '2026-13-45', '2026-02-30', '2027-01-15T09:60']) {
    await assert.rejects(tool('add_reminder').run({ title: 'x', list: 'Dates', remind_at: bad }), /not a valid date/);
    await assert.rejects(tool('add_reminder').run({ title: 'x', list: 'Dates', due_date: bad }), /not a valid date/);
  }
  assert.equal(count('Dates'), 1);
  for (const good of ['2027-01-15T09:30', '2027-01-15', '2027-01-15T09:30:00Z', '2028-02-29T17:00', '2027-01-15T09:30:00-07:00']) {
    await tool('add_reminder').run({ title: 'ok ' + good, list: 'Dates', due_date: good });
  }
  assert.equal(count('Dates'), 6);
  const id = db().lists.Dates[0].id;
  await assert.rejects(tool('update_reminder').run({ id, remind_at: 'banana' }), /not a valid date/);
  await tool('update_reminder').run({ id, remind_at: null });                       // null still clears it
});

test('sync_checklist refuses an impossible day', async () => {
  await assert.rejects(srv.syncChecklist({ day: '2026-13-45', list: 'Days', items: [{ key: 'a', text: 'x' }] }), /not a valid date/);
  assert.equal(count('Days'), 0);
});

test('duplicate keys are refused and nothing is synced', async () => {
  await assert.rejects(srv.syncChecklist({ day: today, list: 'Keys', items: [{ key: 'bt4', text: 'One' }, { key: 'bt4', text: 'Two' }], last_synced: {} }),
    /"bt4" is used more than once/);
  assert.equal(count('Keys'), 0);
});

test('items that are only spaces are skipped everywhere', async () => {
  const r = await srv.syncChecklist({ day: today, list: 'Blank', items: [{ key: 'a', text: '   ' }, { key: 'b', text: 'Real' }], last_synced: {} });
  assert.deepEqual(db().lists.Blank.map(x => x.name), ['Real']);
  assert.equal(r.items.length, 2);                                                    // left as given, just not synced
  await assert.rejects(tool('add_reminder').run({ title: '  ', list: 'Blank' }), /needs a title/);
  const v = await tool('checklist_add').run({ items: [' ', '\t', 'Feed cat'] });
  assert.deepEqual(v.items.map(i => i.text), ['Feed cat']);
});

test('a bad or past alert is reported, not shown as set', async () => {
  await assert.rejects(tool('checklist_add').run({ items: [{ text: 'Call vet', alert: '25:99' }] }), /not a valid time/);
  const r = await srv.syncChecklist({ day: today, list: 'Alerts', items: [{ key: 'a', text: 'Past', alert: '00:00' }, { key: 'b', text: 'Bad', alert: '25:99' }], last_synced: {} });
  assert.match(r.items[0].alert_status, /already passed/);
  assert.match(r.items[1].alert_status, /not a valid/);
  assert.ok(r.actions.some(x => /alert for "Bad" not set/.test(x)));
  assert.ok(db().lists.Alerts.every(x => !x.remindMeDate));
});

test('a rename in Reminders reaches the checklist, and a rename in Claude reaches Reminders', async () => {
  let r = await srv.syncChecklist({ day: today, list: 'Ren', items: [{ key: 'a', text: 'Wash the dog' }], last_synced: {} });
  await tool('update_reminder').run({ id: r.items[0].reminder_id, title: 'Wash the dog and the cat' });   // renamed on the iPhone
  r = await srv.syncChecklist({ day: today, list: 'Ren', items: r.items, last_synced: r.last_synced });
  assert.equal(r.items[0].text, 'Wash the dog and the cat');
  r.items[0].text = 'Walk the dog';                                                   // renamed in Claude
  r = await srv.syncChecklist({ day: today, list: 'Ren', items: r.items, last_synced: r.last_synced });
  assert.equal(db().lists.Ren[0].name, 'Walk the dog');
  assert.equal(db().lists.Ren.length, 1);
  r = await srv.syncChecklist({ day: today, list: 'Ren', items: r.items, last_synced: r.last_synced });
  assert.equal(r.summary, 'Already in sync');
});

test('an item whose text is another item\'s key asks which one is meant', async () => {
  let v = await tool('checklist_get').run({});
  const dog = (await tool('checklist_add').run({ items: ['Walk the dog'] })).items.find(i => i.text === 'Walk the dog');
  v = await tool('checklist_add').run({ items: [dog.key] });                         // an item whose text is "c2", say
  const odd = v.items.find(i => i.text === dog.key);
  await assert.rejects(tool('checklist_set_done').run({ item: dog.key, done: true }), /Use the key/);
  v = await tool('checklist_set_done').run({ item: odd.key, done: true });
  assert.ok(v.items.find(i => i.key === odd.key).done);
  assert.ok(!v.items.find(i => i.key === dog.key).done);
});

test('Reminders errors come back in plain words, without paths on this Mac', () => {
  const raw = '/Users/someone/Library/Application Support/Claude/Claude Extensions/ars/server/jxa.js: execution error: Error: Error: Can\'t get object. (-1728)';
  const out = srv.plainError(raw);
  assert.match(out, /No reminder with that id/);
  assert.ok(!/Users|jxa\.js|-1728/.test(out));
  const other = srv.plainError('/Users/x/ext/server/jxa.js: execution error: Error: No Reminders list named "Foo" (-2700)');
  assert.equal(other, 'No Reminders list named "Foo"');
});

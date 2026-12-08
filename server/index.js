#!/usr/bin/env node
// Apple Reminders Sync: a local MCP server for Claude and other MCP clients (stdio, zero dependencies).
// Talks to the macOS Reminders app through osascript (JavaScript for Automation).
// Set REMINDERS_FAKE_FILE=/path/to/db.json to run without a Mac (used by the tests).
'use strict';
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline');

const VERSION = '1.4.2';
const SMART_LISTS = ['today', 'scheduled', 'all', 'flagged', 'completed', 'assigned to me'];
const cfg = (v) => String(v || '').trim().replace(/^\$\{.*\}$/, '');
const DEFAULT_LIST = cfg(process.env.DEFAULT_LIST) || 'Claude';
const AUTO_CREATE = cfg(process.env.AUTO_CREATE_LIST) !== 'false';
// Background sync of the built-in checklist: minutes between runs. Default 1 (as often as is practical); 0 turns it off.
const SYNC_MINUTES = (() => { const v = cfg(process.env.SYNC_INTERVAL_MINUTES); if (v === '') return 1; const n = Number(v); return isFinite(n) && n >= 0 ? n : 1; })();
const CARRY_OVER = cfg(process.env.CARRY_OVER_UNDONE) !== 'false';
const STATE_DIR = cfg(process.env.STATE_DIR) || path.join(require('os').homedir(), 'Library', 'Application Support', 'apple-reminders-sync');
const STATE_FILE = path.join(STATE_DIR, 'checklist.json');
const JXA_FILE = path.join(__dirname, 'jxa.js');
const MAIL_JXA_FILE = path.join(__dirname, 'mail-jxa.js');
const FAKE = process.env.REMINDERS_FAKE_FILE;
const inbox = require('./inbox.js');
// Inbox: turn mail that needs a reply into reminders and checklist items. Off unless turned on at setup.
const INBOX_ON = cfg(process.env.INBOX_ENABLED) === 'true';
const INBOX_RULE = inbox.RULES.includes(cfg(process.env.INBOX_RULE)) ? cfg(process.env.INBOX_RULE) : 'unread-known';
const MAIL_ACCOUNT = cfg(process.env.MAIL_ACCOUNT);
const INBOX_DAYS = (() => { const n = Number(cfg(process.env.INBOX_LOOKBACK_DAYS)); return isFinite(n) && n >= 1 ? Math.min(14, Math.round(n)) : 3; })();
const MAIL_FILE = () => path.join(STATE_DIR, 'mail.json');
const RUNS_FILE = () => path.join(STATE_DIR, 'runs.json');
// A gap longer than this between syncs gets an explanation (Mac asleep, or Claude not running).
const GAP_MINUTES = Math.max(90, SYNC_MINUTES * 3);

// ---------- backend ----------
function realCall(req, file = JXA_FILE, app = 'Reminders') {
  return new Promise((resolve, reject) => {
    execFile('/usr/bin/osascript', ['-l', 'JavaScript', file, JSON.stringify(req)],
      { timeout: 90000, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || err.message || err);
          if (/-1743|not allowed|Not authorized/i.test(msg)) {
            return reject(new Error(`macOS blocked access to ${app}. Open System Settings > Privacy & Security > Automation, find Claude and turn on ${app}, then try again.`));
          }
          const why = err.killed ? ' (timed out)' : err.signal ? ' (signal ' + err.signal + ')' : err.code !== undefined ? ' (exit ' + err.code + ')' : '';
          return reject(new Error(plainError(String(stderr || '').trim(), app) || app + ' did not answer' + why));
        }
        try { resolve(JSON.parse(stdout)); } catch (e) { reject(new Error(`Unexpected reply from ${app}: ` + stdout.slice(0, 200))); }
      });
  });
}

function fakeCall(req) {
  const db = fs.existsSync(FAKE) ? JSON.parse(fs.readFileSync(FAKE, 'utf8')) : { lists: { Claude: [] }, seq: 0 };
  const now = req.now || new Date().toISOString();
  const save = () => fs.writeFileSync(FAKE, JSON.stringify(db, null, 2));
  const list = (n) => { if (!db.lists[n]) throw new Error('No Reminders list named "' + n + '"'); return db.lists[n]; };
  const find = (id) => { for (const k in db.lists) { const i = db.lists[k].findIndex(x => x.id === id); if (i >= 0) return [k, i]; } throw new Error('No reminder ' + id); };
  switch (req.op) {
    case 'lists': return Object.keys(db.lists).map(n => ({ name: n, open: db.lists[n].filter(r => !r.completed).length }));
    case 'ensure': { if (db.lists[req.list]) return { list: req.list, created: false }; db.lists[req.list] = []; save(); return { list: req.list, created: true }; }
    case 'read': return list(req.list);
    case 'search': {
      const out = [];
      for (const k in db.lists) for (const r of db.lists[k]) {
        if (!r.name.toLowerCase().includes(String(req.query).toLowerCase())) continue;
        if (req.completed !== undefined && r.completed !== !!req.completed) continue;
        out.push({ ...r, list: k });
      }
      return out.slice(0, req.limit || 50);
    }
    case 'add': {
      const r = { id: 'x-apple-reminder://FAKE-' + (++db.seq), name: req.title, body: req.notes || '', completed: !!req.completed,
        creationDate: now, modificationDate: now, completionDate: req.completed ? now : null, remindMeDate: req.remindAt || null, dueDate: req.dueDate || null };
      list(req.list).push(r); save(); return { id: r.id };
    }
    case 'update': {
      const [k, i] = find(req.id); const r = db.lists[k][i];
      if ('title' in req) r.name = req.title;
      if ('notes' in req) r.body = req.notes || '';
      if ('remindAt' in req) r.remindMeDate = req.remindAt || null;
      if ('dueDate' in req) r.dueDate = req.dueDate || null;
      if ('completed' in req) { r.completed = !!req.completed; r.completionDate = r.completed ? now : null; }
      r.modificationDate = now; save(); return { id: r.id, name: r.name, completed: r.completed };
    }
    case 'delete': { const [k, i] = find(req.id); const [r] = db.lists[k].splice(i, 1); save(); return { id: r.id, name: r.name, deleted: true }; }
    case 'mail_scan': {   // stands in for mail-jxa.js: db.mail = { running, me, inbox: [...], sent: [...] }
      const m = db.mail || { running: false };
      if (m.running === false) return { running: false };
      const acct = (x) => !req.account || String(x.account || '').toLowerCase() === req.account.toLowerCase();
      const box = (m.inbox || []).filter(acct);
      const track = {};
      for (const id of req.track || []) { const f = box.find(x => x.messageId === id); track[id] = { found: !!f, replied: !!(f && f.replied) }; }
      return { running: true, accounts: [], me: m.me || [], notes: [], track,
        inbox: box.filter(x => Date.parse(x.dateReceived) > Date.parse(req.since)),
        sent: (m.sent || []).filter(x => Date.parse(x.dateSent) > Date.parse(req.sentSince)) };
    }
  }
  throw new Error('Unknown op ' + req.op);
}

// Turn an osascript error into plain words, without the path to the extension on this Mac.
function plainError(msg, app = 'Reminders') {
  let m = String(msg || '').trim();
  if (!m) return '';
  if (/-1728|Can.t get object/i.test(m)) return `${app === 'Reminders' ? 'No reminder' : 'Nothing'} with that id. It may have been deleted, or the id is wrong; read the list again to get current ids.`;
  if (/-1712|timed out/i.test(m)) return `${app} took too long to answer. Try again in a moment.`;
  m = m.replace(/(?:\/[^\s:'"]+)+\.js:\s*/g, '')                 // the script path osascript puts in front
       .replace(/(?:\/Users|\/private|\/var)\/[^\s:'"]+/g, '…')    // any other path on this Mac
       .replace(/^execution error:\s*/i, '').replace(/^(?:Error:\s*)+/, '').replace(/\s*\(-?\d+\)\s*$/, '');
  return m.slice(0, 300);
}

// Dates arrive as local date-times like 2027-01-15T09:30 (seconds, a time zone or just a date are fine too).
// Anything else, or a date that doesn't exist on the calendar, is refused instead of being saved as 1904.
const DT_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
function checkDateTime(v, field) {
  const s = String(v).trim();
  const m = DT_RE.exec(s);
  const bad = () => new Error(`${field} "${v}" is not a valid date. Use a local date-time like 2027-01-15T09:30, or a date like 2027-01-15.`);
  if (!m) throw bad();
  const [, y, mo, d, h = '0', mi = '0', se = '0'] = m;
  const cal = new Date(Date.UTC(+y, +mo - 1, +d));
  if (cal.getUTCFullYear() !== +y || cal.getUTCMonth() !== +mo - 1 || cal.getUTCDate() !== +d) throw bad();
  if (+h > 23 || +mi > 59 || +se > 59) throw bad();
  return s;
}
function checkDay(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v || '')) throw new Error('day must be YYYY-MM-DD');
  checkDateTime(v, 'day');
  return v;
}
// A checklist alert is HH:MM, 24-hour local time.
const validAlert = (a) => { const m = /^(\d{2}):(\d{2})$/.exec(String(a || '')); return !!m && +m[1] < 24 && +m[2] < 60; };
const blank = (s) => !String(s == null ? '' : s).trim();

const call = (req) => FAKE ? Promise.resolve().then(() => fakeCall(req)) : realCall(req);
const callMail = (req) => FAKE ? Promise.resolve().then(() => fakeCall(req)) : realCall(req, MAIL_JXA_FILE, 'Mail');

// ---------- helpers ----------
// Each synced reminder carries a small marker in its notes so it can be matched to its checklist item.
// "daily-todo" is the marker used by v1.0; it is still recognised.
const MARK_RE = /\[(?:checklist-sync|daily-todo) (\d{4}-\d{2}-\d{2}) ([A-Za-z0-9_-]+)\]/;
const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
function localDay(v) {
  if (!v) return null;
  const d = new Date(v); if (isNaN(d)) return null;
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
// Which reminder belongs to which checklist item is kept in a small file on this Mac
// (id -> {day, key}), so nothing technical shows up in the reminders themselves.
const LINKS_FILE = () => path.join(STATE_DIR, 'links.json');
function loadLinks() { try { return JSON.parse(fs.readFileSync(LINKS_FILE(), 'utf8')); } catch (e) { return {}; } }
function saveLinks(l) {
  const cutoff = localDay(new Date(Date.now() - 21 * 86400000));
  for (const id of Object.keys(l)) if (!l[id].day || l[id].day < cutoff) delete l[id];   // forget links older than three weeks
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(LINKS_FILE() + '.tmp', JSON.stringify(l)); fs.renameSync(LINKS_FILE() + '.tmp', LINKS_FILE());
}
const stripMarker = (body) => String(body || '').replace(MARK_RE, '').trim();

function slim(r) {
  return { id: r.id, title: r.name, list: r.list, notes: String(r.body || '').replace(MARK_RE, '').trim() || undefined, completed: r.completed,
    remind_at: r.remindMeDate || undefined, due: r.dueDate || undefined, completed_at: r.completionDate || undefined, created_at: r.creationDate };
}
function checkList(name) {
  if (SMART_LISTS.includes(norm(name))) {
    throw new Error(`"${name}" is a Reminders smart list, which apps cannot write to. Use a regular list instead, for example "${DEFAULT_LIST === name ? 'Claude' : DEFAULT_LIST}".`);
  }
  return name;
}
async function useList(name, create) {
  const n = checkList(name || DEFAULT_LIST);
  if (create && AUTO_CREATE) await call({ op: 'ensure', list: n });
  return n;
}

// ---------- one sync at a time, across every copy of this server ----------
// Claude Desktop, Cowork and Claude Code can each start their own copy. Without this lock two copies
// could both see an item with no reminder yet and both create one (duplicate reminders).
const LOCK_FILE = path.join(STATE_DIR, 'sync.lock');
const LOCK_STALE_MS = 2 * 60 * 1000;
let lockDepth = 0;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function withLock(fn) {
  if (lockDepth > 0) { lockDepth++; try { return await fn(); } finally { lockDepth--; } }
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const deadline = Date.now() + 100000;
  for (;;) {
    try { const fd = fs.openSync(LOCK_FILE, 'wx'); fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}`); fs.closeSync(fd); break; }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try { if (Date.now() - fs.statSync(LOCK_FILE).mtimeMs > LOCK_STALE_MS) fs.unlinkSync(LOCK_FILE); } catch (e2) { /* another copy just took or freed it */ }
      if (Date.now() > deadline) throw new Error('Another sync is still running; try again in a minute.');
      await sleep(150 + Math.floor(Math.random() * 200));
    }
  }
  lockDepth = 1;
  try { return await fn(); } finally { lockDepth = 0; try { fs.unlinkSync(LOCK_FILE); } catch (e) { /* already gone */ } }
}

// ---------- inbox: mail that needs a reply ----------
// mail.json on this Mac keeps the messages being followed: messageId -> {key, text, address, subject, received, link, ...}.
// Only sender, subject, date and Message-ID are stored; never message bodies.
const readJson = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return dflt; } };
const writeJson = (f, v) => { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(f + '.tmp', JSON.stringify(v)); fs.renameSync(f + '.tmp', f); };
const loadMail = () => { const m = readJson(MAIL_FILE(), {}); m.tracked = m.tracked || {}; return m; };
function saveMail(m) {
  const cutoff = Date.now() - 30 * 86400000;
  for (const [id, t] of Object.entries(m.tracked)) if ((Date.parse(t.received) || 0) < cutoff) delete m.tracked[id];
  writeJson(MAIL_FILE(), m);
}
const iso = (ms) => new Date(ms).toISOString();

// Ask Apple Mail what's new. Throttled to the sync interval (at least 2 minutes) unless force is set.
async function scanMail(store, force) {
  const now = Date.now();
  const every = Math.max(2, SYNC_MINUTES || 0) * 60000 - 5000;
  if (!force && store.last_scan_at && now - Date.parse(store.last_scan_at) < every) return { skipped: true };
  const knownStale = !store.known || !store.known.at || now - Date.parse(store.known.at) > 6 * 3600000;
  const open = Object.entries(store.tracked).filter(([, t]) => !t.closed);
  const oldest = open.reduce((m, [, t]) => Math.min(m, Date.parse(t.received) || now), now - INBOX_DAYS * 86400000);
  const req = { op: 'mail_scan', since: iso(now - INBOX_DAYS * 86400000), account: MAIL_ACCOUNT, max: 60,
    sentSince: iso(knownStale ? now - 180 * 86400000 : Math.max(oldest, now - 15 * 86400000)),
    sentMax: knownStale ? 800 : 300, track: open.map(([id]) => id).slice(0, 60) };
  const res = await callMail(req);
  store.last_scan_at = iso(now);
  if (!res.running) return { not_running: true };
  const sentTo = [];
  for (const s of res.sent || []) for (const x of s.to || []) { const a = inbox.addressOf(x); if (a) sentTo.push(a); }
  const known = new Set(knownStale ? [] : (store.known.addrs || []));
  for (const a of sentTo) known.add(a);
  store.known = { at: knownStale ? iso(now) : store.known.at, addrs: [...known].slice(-3000) };
  return res;
}

// Before the Reminders sync: follow new mail that needs a reply, notice replies, and put open ones on the checklist.
async function mailBefore(items, actions, store, force) {
  const info = { rule: INBOX_RULE, added: 0, closed: 0 };
  let scan = null;
  try { scan = await scanMail(store, force); }
  catch (e) { info.error = 'Mail not checked: ' + String(e.message || e).slice(0, 200); }
  if (scan && scan.not_running) info.note = 'Apple Mail is closed, so new mail wasn\'t checked. Open Mail on this Mac to include it.';
  if (scan && scan.running) {
    info.checked_at = store.last_scan_at;
    if (scan.notes && scan.notes.length) info.note = scan.notes.join('. ');
    const me = new Set((scan.me || []).map(a => String(a).toLowerCase()));
    const known = new Set((store.known && store.known.addrs) || []);
    for (const m of inbox.needsReply(scan.inbox, { rule: INBOX_RULE, me, known })) {
      const id = inbox.cleanId(m.messageId);
      if (store.tracked[id]) continue;
      const { name, address } = inbox.parseSender(m.sender);
      // One reminder per conversation: a second message in the same thread doesn't add another.
      if (Object.values(store.tracked).some(t => !t.closed && t.address === address && inbox.normSubject(t.subject) === inbox.normSubject(m.subject))) continue;
      store.tracked[id] = { key: inbox.keyFor(id), text: inbox.titleFor(name, address, m.subject), name, address,
        subject: String(m.subject || ''), received: m.dateReceived ? new Date(m.dateReceived).toISOString() : iso(Date.now()),
        account: m.account, link: inbox.mailLink(id), added_at: iso(Date.now()) };
      info.added++;
    }
    const byId = new Map((scan.inbox || []).map(m => [inbox.cleanId(m.messageId), m]));
    for (const [id, t] of Object.entries(store.tracked)) {
      if (t.closed) continue;
      const tr = scan.track && scan.track[id];
      if ((tr && tr.replied) || (byId.get(id) && byId.get(id).replied) || inbox.repliedBySent(t, scan.sent)) t.closed = 'replied';
      else if (tr && tr.found === false) t.closed = 'archived';
      if (t.closed) { t.closed_at = iso(Date.now()); info.closed++; }
    }
  }
  for (const t of Object.values(store.tracked)) {
    const it = items.find(x => x.key === t.key);
    if (t.closed && t.closed !== 'removed' && !t.closed_applied) {
      t.closed_applied = true;
      const why = t.closed === 'replied' ? 'you replied' : 'no longer in your inbox';
      if (it && !it.done) { it.done = true; actions.push(`ticked "${t.text}" (${why})`); }
      else if (!it && t.reminder_id && !t.done) {
        // Not on this checklist (a new day, say): tick the reminder itself.
        try { await call({ op: 'update', id: t.reminder_id, completed: true }); actions.push(`ticked "${t.text}" in Reminders (${why})`); }
        catch (e) { /* the reminder is gone; nothing to tick */ }
      }
      continue;
    }
    if (!t.closed && !t.done && !it) {
      items.push({ key: t.key, text: t.text, done: false, source: 'mail', reminder_id: t.reminder_id, mail_link: t.link });
      if (!t.reminder_id) actions.push(`added "${t.text}" from Mail`);
    }
  }
  return info;
}

// After the Reminders sync: remember each reminder, and whether it was ticked or deleted.
function mailAfter(items, removedKeys, store, info) {
  for (const t of Object.values(store.tracked)) {
    const it = items.find(x => x.key === t.key);
    if (it) { t.reminder_id = it.reminder_id; t.done = !!it.done; }
    else if (removedKeys.has(t.key) && !t.closed) { t.closed = 'removed'; t.closed_at = iso(Date.now()); }
  }
  info.waiting = Object.values(store.tracked).filter(t => !t.closed && !t.done).length;
  saveMail(store);
}

// ---------- noticing a stalled sync ----------
function readPmsetLog() {
  if (FAKE) { try { return Promise.resolve(fs.readFileSync(process.env.PMSET_LOG_FILE, 'utf8')); } catch (e) { return Promise.resolve(null); } }
  return new Promise((resolve) => execFile('/usr/bin/pmset', ['-g', 'log'], { timeout: 30000, maxBuffer: 80 * 1024 * 1024 },
    (err, stdout) => resolve(err ? null : String(stdout))));
}
async function noteRun() {
  const runs = readJson(RUNS_FILE(), {});
  const now = Date.now(), prev = Date.parse(runs.last_sync_at || '');
  let stall;
  if (prev && now - prev > GAP_MINUTES * 60000) {
    stall = inbox.explainGap(prev, now, await readPmsetLog());
    runs.last_gap = stall;
  }
  runs.last_sync_at = iso(now);
  writeJson(RUNS_FILE(), runs);
  return stall;
}

// ---------- the two-way sync ----------
// items: a checklist [{key,text,done,alert?,reminder_id?}]; last_synced: {key:{done}} returned by the previous run.
// Per item: whichever side changed since the last sync wins; with no history, a tick on either side wins.
const syncChecklist = (a) => withLock(() => syncChecklistUnlocked(a));
async function syncChecklistUnlocked(a) {
  const day = a.day;
  checkDay(day);
  const items = Array.isArray(a.items) ? a.items.map(x => ({ ...x })) : [];
  // Each key must be unique: two items sharing one would make two reminders that only one of them tracks.
  const seen = new Set(), dupes = new Set();
  for (const it of items) if (it.key) { if (seen.has(it.key)) dupes.add(it.key); seen.add(it.key); }
  if (dupes.size) throw new Error(`Each checklist item needs its own key; ${[...dupes].map(k => '"' + k + '"').join(', ')} ${dupes.size > 1 ? 'are' : 'is'} used more than once. Nothing was synced.`);
  const listName = await useList(a.list, true);
  const last = a.last_synced || {};
  const create = a.create_missing !== false;
  const doImport = a.import_new !== false;
  const actions = [];
  const today = localDay(new Date());
  const withMail = day === today && (a.include_mail !== undefined ? !!a.include_mail : INBOX_ON);
  const mailStore = withMail ? loadMail() : null;
  const mailInfo = withMail ? await mailBefore(items, actions, mailStore, !!a.check_mail_now) : undefined;
  const stall = day === today ? await noteRun() : undefined;

  let rems = await call({ op: 'read', list: listName });
  const links = loadLinks();
  // Move tags written by earlier versions out of the notes and into the links file.
  for (const r of rems) {
    const m = MARK_RE.exec(r.body || '');
    if (!m) continue;
    if (!links[r.id]) links[r.id] = { day: m[1], key: m[2] };
    const clean = stripMarker(r.body);
    await call({ op: 'update', id: r.id, notes: clean });
    r.body = clean;
  }
  const linkOf = (r) => links[r.id];
  // Clean up duplicates: two reminders carrying the same tag for this day are copies of one item.
  // Keep the one the checklist already points at (or the oldest) and delete the identical extras.
  const linked = new Set(items.map(i => i.reminder_id).filter(Boolean));
  const groups = new Map();
  for (const r of rems) { const l = linkOf(r); if (l && l.day === day) { if (!groups.has(l.key)) groups.set(l.key, []); groups.get(l.key).push(r); } }
  const dropped = new Set();
  for (const [, g] of groups) {
    if (g.length < 2) continue;
    g.sort((x, y) => (linked.has(y.id) - linked.has(x.id)) || String(x.creationDate).localeCompare(String(y.creationDate)));
    const keep = g[0];
    for (const extra of g.slice(1)) {
      if (norm(extra.name) !== norm(keep.name)) continue;   // only exact copies
      if (extra.completed && !keep.completed) { await call({ op: 'update', id: keep.id, completed: true }); keep.completed = true; }
      await call({ op: 'delete', id: extra.id });
      dropped.add(extra.id); delete links[extra.id];
      actions.push(`removed a duplicate of "${keep.name}" in Reminders`);
    }
  }
  if (dropped.size) rems = rems.filter(r => !dropped.has(r.id));
  const used = new Set();
  const byMark = new Map();
  for (const r of rems) { const l = linkOf(r); if (l && l.day === day && !byMark.has(l.key)) byMark.set(l.key, r); }

  for (const it of items) {
    if (!it.key || blank(it.text)) continue;
    let r = byMark.get(it.key);
    if (!r && it.reminder_id) r = rems.find(x => x.id === it.reminder_id);
    if (!r && it.reminder_id) {
      // It was linked before and is gone now: deleted (on iPhone, Mac, or by another app) or moved to another list.
      // Take it off the checklist instead of recreating it.
      it._removed = true;
      actions.push(`removed "${it.text}" from the checklist (deleted or moved in Reminders)`);
      continue;
    }
    if (!r) {
      // adopt an unmarked reminder with the same title made that day, instead of creating a duplicate
      r = rems.find(x => !used.has(x.id) && !linkOf(x) && norm(x.name) === norm(it.text) && localDay(x.creationDate) === day);
      if (r) { links[r.id] = { day, key: it.key }; actions.push(`linked existing reminder "${it.text}"`); }
    }
    if (!r) {
      if (!create) continue;
      let remindAt = null;
      delete it.alert_status;
      if (it.alert) {
        // Say plainly when an alert can't be used, instead of showing it as if it were set.
        if (!validAlert(it.alert)) it.alert_status = `not set: "${it.alert}" is not a valid HH:MM time`;
        else if (new Date(`${day}T${it.alert}:00`) <= new Date()) it.alert_status = `not set: ${it.alert} had already passed`;
        else remindAt = `${day}T${it.alert}:00`;
        if (it.alert_status) actions.push(`alert for "${it.text}" ${it.alert_status}`);
      }
      const res = await call({ op: 'add', list: listName, title: it.text, notes: it.mail_link || undefined, remindAt, completed: !!it.done });
      links[res.id] = { day, key: it.key };
      it.reminder_id = res.id; used.add(res.id);
      actions.push(`created reminder "${it.text}"${remindAt ? ' with alert ' + it.alert : ''}${it.done ? ' (already done)' : ''}`);
      continue;
    }
    used.add(r.id); it.reminder_id = r.id; links[r.id] = { day, key: it.key };
    // Titles: whichever side was renamed since the last sync wins (a rename on the iPhone reaches the checklist).
    if (norm(r.name) !== norm(it.text) && !blank(r.name)) {
      const prevText = last[it.key] && typeof last[it.key].text === 'string' ? last[it.key].text : undefined;
      if (prevText !== undefined && norm(it.text) !== norm(prevText)) {
        await call({ op: 'update', id: r.id, title: it.text });
        actions.push(`renamed "${r.name}" to "${it.text}" in Reminders`);
      } else if (prevText !== undefined) {
        actions.push(`renamed "${it.text}" to "${r.name}" on the checklist (renamed in Reminders)`);
        it.text = r.name;
      }
    }
    const p = !!it.done, q = !!r.completed;
    if (p === q) continue;
    const prev = last[it.key] && typeof last[it.key].done === 'boolean' ? last[it.key].done : undefined;
    let winner;
    if (prev === undefined) winner = true;          // first sync: a tick anywhere counts
    else if (p !== prev) winner = p;                // checklist side changed
    else winner = q;                                // Reminders side changed
    if (winner !== q) { await call({ op: 'update', id: r.id, completed: winner }); actions.push(`${winner ? 'ticked' : 'unticked'} "${it.text}" in Reminders`); }
    if (winner !== p) { it.done = winner; actions.push(`${winner ? 'ticked' : 'unticked'} "${it.text}" on the checklist`); }
  }

  if (doImport) {
    for (const r of rems) {
      if (used.has(r.id) || linkOf(r)) continue;
      if (localDay(r.creationDate) !== day) continue;   // only reminders added to the list that day
      if (items.some(x => norm(x.text) === norm(r.name))) continue;
      const key = 'r' + String(r.id).replace(/[^A-Za-z0-9]/g, '').slice(-10);
      links[r.id] = { day, key };
      items.push({ key, text: r.name, done: !!r.completed, source: 'reminders', reminder_id: r.id });
      actions.push(`added "${r.name}" from Reminders to the checklist`);
    }
  }

  const removedKeys = new Set();
  for (let i = items.length - 1; i >= 0; i--) if (items[i]._removed) { removedKeys.add(items[i].key); items.splice(i, 1); }
  saveLinks(links);
  if (withMail) mailAfter(items, removedKeys, mailStore, mailInfo);
  const lastOut = {};
  for (const it of items) if (it.key) lastOut[it.key] = { done: !!it.done, text: String(it.text || '') };
  return { day, list: listName, items, last_synced: lastOut, synced_at: new Date().toISOString(),
    note: day !== today ? `${day} is not today (${today}) on this Mac.` : undefined,
    mail: mailInfo, stall: stall ? stall.text : undefined,
    actions, summary: actions.length ? `${actions.length} change(s)` : 'Already in sync' };
}

// ---------- built-in checklist (kept on this Mac, synced in the background) ----------
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { return { day: null, items: [], last_synced: {}, seq: 0 }; }
}
function saveState(s) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const tmp = STATE_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2));
  fs.renameSync(tmp, STATE_FILE);
}
// Move to today: undone items carry over (unless turned off), done ones drop off.
function rollDay(s) {
  const today = localDay(new Date());
  if (s.day === today) return s;
  const keep = s.day && CARRY_OVER ? s.items.filter(i => !i.done).map(i => ({ ...i, carried_from: i.carried_from || s.day })) : [];
  return { day: today, items: keep, last_synced: {}, seq: s.seq || 0, previous_day: s.day || undefined };
}
let syncing = null;
async function syncLocal() {
  if (syncing) return syncing;                       // never run two syncs at once
  syncing = withLock(async () => {
    const s = rollDay(loadState());
    const res = await syncChecklist({ day: s.day, list: DEFAULT_LIST, items: s.items, last_synced: s.last_synced });
    const next = { ...s, items: res.items, last_synced: res.last_synced, synced_at: res.synced_at, last_actions: res.actions };
    saveState(next);
    return { ...res, carried_over: s.items.filter(i => i.carried_from).length || undefined };
  });
  try { return await syncing; } finally { syncing = null; }
}
// Find a checklist item by its key or its text. If the words match one item's key and a different item's text
// (an item called "c2", say), ask which one is meant rather than guessing.
function findItem(s, ref) {
  const byKey = s.items.find(i => i.key === ref);
  const byText = s.items.filter(i => norm(i.text) === norm(ref));
  const other = byText.find(i => i !== byKey);
  if (byKey && other) throw new Error(`"${ref}" is the key of "${byKey.text}" and also the text of another item (key ${other.key}). Use the key to say which one.`);
  const it = byKey || byText[0];
  if (!it) throw new Error('No checklist item "' + ref + '" today');
  return it;
}
function newKey(s) { s.seq = (s.seq || 0) + 1; return 'c' + s.seq; }
async function editLocal(fn) {
  if (syncing) { try { await syncing; } catch (e) { /* the edit still goes ahead */ } }
  const s = await withLock(async () => { const st = rollDay(loadState()); fn(st); saveState(st); return st; });
  try { return await syncLocal(); }
  catch (e) { return { day: s.day, items: s.items, warning: 'Saved, but could not reach Reminders yet: ' + (e.message || e) }; }
}
const view = (r) => ({ day: r.day, list: DEFAULT_LIST, items: (r.items || []).map(i => ({ key: i.key, text: i.text, done: !!i.done, alert: i.alert, alert_status: i.alert_status, carried_from: i.carried_from, from_reminders: i.source === 'reminders' || undefined, from_mail: i.source === 'mail' || undefined })),
  mail: r.mail, stall: r.stall,
  actions: r.actions && r.actions.length ? r.actions : undefined, warning: r.warning, background_sync: SYNC_MINUTES > 0 ? `every ${SYNC_MINUTES} min` : 'off' });

// ---------- MCP tools ----------
const SYNC_SCHEMA = { type: 'object', required: ['day', 'items'], properties: {
  day: { type: 'string', description: 'YYYY-MM-DD, the date the checklist belongs to' },
  list: { type: 'string', description: `Reminders list to sync with (default "${DEFAULT_LIST}"; created if missing; smart lists like "Today" are not allowed)` },
  items: { type: 'array', description: 'The checklist. key must stay stable between runs.', items: { type: 'object', required: ['key', 'text'], properties: {
    key: { type: 'string' }, text: { type: 'string' }, done: { type: 'boolean' },
    alert: { type: 'string', description: 'Optional HH:MM 24-hour local time for a Reminders alert' }, reminder_id: { type: 'string' }, source: { type: 'string' } } } },
  last_synced: { type: 'object', description: 'The last_synced map returned by the previous sync for this day ({} the first time)' },
  create_missing: { type: 'boolean', description: 'Create reminders for checklist items that have none (default true)' },
  import_new: { type: 'boolean', description: 'Bring reminders added to the list that day onto the checklist (default true)' },
  include_mail: { type: 'boolean', description: 'Also bring in Apple Mail that needs a reply, and tick those items when you reply (default: on if the inbox setting is on; today only)' },
  check_mail_now: { type: 'boolean', description: 'Check Mail on this run even if it was checked in the last few minutes' } } };
const SYNC_DESC = 'Two-way sync between a checklist (a to-do list kept in a Claude page, doc, note or file) and an Apple Reminders list. Creates missing reminders, carries ticks both ways (the side that changed since the last sync wins), and imports reminders added on iPhone, iPad or Mac that day. With the inbox setting on, it also adds "Reply to ..." items for Apple Mail that needs a reply (source "mail") and ticks them once you reply. Store the returned items and last_synced and pass them back on the next run. If the result has a "stall" text, the sync hadn\'t run for a while; save it where the person will see it.';

const TOOLS = [
  { name: 'list_reminder_lists', description: 'List the Apple Reminders lists on this Mac, with how many open reminders each has.',
    inputSchema: { type: 'object', properties: {} }, annotations: { title: 'List Reminders lists', readOnlyHint: true },
    run: async () => call({ op: 'lists' }) },
  { name: 'get_reminders', description: `Read reminders from one Apple Reminders list (default "${DEFAULT_LIST}").`,
    inputSchema: { type: 'object', properties: {
      list: { type: 'string', description: 'List name' },
      include_completed: { type: 'boolean', description: 'Also return completed reminders (default false)' },
      completed_since: { type: 'string', description: 'With include_completed, only completed ones finished on or after this date (YYYY-MM-DD)' } } },
    annotations: { title: 'Read reminders', readOnlyHint: true },
    run: async (a) => {
      const rs = await call({ op: 'read', list: checkList(a.list || DEFAULT_LIST) });
      return rs.filter(r => !r.completed || (a.include_completed && (!a.completed_since || (localDay(r.completionDate) || '') >= a.completed_since))).map(slim);
    } },
  { name: 'search_reminders', description: 'Find reminders in any list whose title contains some text.',
    inputSchema: { type: 'object', required: ['query'], properties: {
      query: { type: 'string' }, completed: { type: 'boolean', description: 'Only open (false) or only completed (true); omit for both' },
      limit: { type: 'integer', description: 'Maximum results (default 50)' } } },
    annotations: { title: 'Search reminders', readOnlyHint: true },
    // Searches list by list with the same read that get_reminders uses, which works on every macOS version.
    run: async (a) => {
      const q = norm(a.query), lim = a.limit || 50, out = [], skipped = [];
      for (const l of await call({ op: 'lists' })) {
        let rs; try { rs = await call({ op: 'read', list: l.name }); } catch (e) { skipped.push(l.name); continue; }
        for (const r of rs) {
          if (!norm(r.name).includes(q)) continue;
          if (a.completed !== undefined && !!r.completed !== !!a.completed) continue;
          out.push(slim({ ...r, list: l.name })); if (out.length >= lim) return out;
        }
      }
      return skipped.length ? { results: out, skipped_lists: skipped } : out;
    } },
  { name: 'create_reminder_list', description: 'Create a new Apple Reminders list (does nothing if it already exists).',
    inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
    annotations: { title: 'Create a list', idempotentHint: true },
    run: async (a) => call({ op: 'ensure', list: checkList(a.name) }) },
  { name: 'add_reminder', description: 'Add a reminder to an Apple Reminders list, optionally with an alert time and due date.',
    inputSchema: { type: 'object', required: ['title'], properties: {
      title: { type: 'string' }, list: { type: 'string' }, notes: { type: 'string' },
      remind_at: { type: 'string', description: 'Local date-time for the alert, e.g. 2027-01-15T09:30' },
      due_date: { type: 'string', description: 'Local due date-time, e.g. 2027-01-15T17:00' } } },
    annotations: { title: 'Add a reminder' },
    run: async (a) => {
      if (blank(a.title)) throw new Error('A reminder needs a title with some text in it.');
      const remindAt = a.remind_at ? checkDateTime(a.remind_at, 'remind_at') : undefined;
      const dueDate = a.due_date ? checkDateTime(a.due_date, 'due_date') : undefined;
      return call({ op: 'add', list: await useList(a.list, true), title: String(a.title).trim(), notes: a.notes, remindAt, dueDate });
    } },
  { name: 'set_reminder_completed', description: 'Tick or untick a reminder by its id.',
    inputSchema: { type: 'object', required: ['id', 'completed'], properties: { id: { type: 'string' }, completed: { type: 'boolean' } } },
    annotations: { title: 'Complete a reminder', idempotentHint: true },
    run: async (a) => call({ op: 'update', id: a.id, completed: a.completed }) },
  { name: 'update_reminder', description: 'Change a reminder\'s title, notes, alert time or due date by its id.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' }, title: { type: 'string' }, notes: { type: 'string' },
      remind_at: { type: ['string', 'null'], description: 'Local date-time, or null to remove the alert' },
      due_date: { type: ['string', 'null'], description: 'Local date-time, or null to remove the due date' } } },
    annotations: { title: 'Edit a reminder', idempotentHint: true },
    run: async (a) => { const req = { op: 'update', id: a.id };
      if ('title' in a) { if (blank(a.title)) throw new Error('A reminder needs a title with some text in it.'); req.title = String(a.title).trim(); }
      if ('notes' in a) req.notes = a.notes;
      if ('remind_at' in a) req.remindAt = a.remind_at ? checkDateTime(a.remind_at, 'remind_at') : null;
      if ('due_date' in a) req.dueDate = a.due_date ? checkDateTime(a.due_date, 'due_date') : null;
      return call(req); } },
  { name: 'delete_reminder', description: 'Permanently delete a reminder by its id. Prefer set_reminder_completed unless the user asked to delete.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
    annotations: { title: 'Delete a reminder', destructiveHint: true },
    run: async (a) => call({ op: 'delete', id: a.id }) },
  { name: 'checklist_get', description: `Show today's checklist, synced with the "${DEFAULT_LIST}" list in Apple Reminders first, so ticks made on iPhone, iPad or Mac are included.`,
    inputSchema: { type: 'object', properties: {} }, annotations: { title: "Today's checklist" },
    run: async () => view(await syncLocal()) },
  { name: 'checklist_add', description: `Add items to today's checklist. Each one appears in the "${DEFAULT_LIST}" Reminders list right away.`,
    inputSchema: { type: 'object', required: ['items'], properties: { items: { type: 'array', items: { anyOf: [ { type: 'string' },
      { type: 'object', required: ['text'], properties: { text: { type: 'string' }, alert: { type: 'string', description: 'Optional HH:MM 24-hour local alert time' } } } ] } } } },
    annotations: { title: 'Add to checklist' },
    run: async (a) => {
      const add = [];
      for (const x of a.items || []) {
        const it = typeof x === 'string' ? { text: x } : (x || {});
        if (blank(it.text)) continue;                                     // empty or spaces only
        if (it.alert && !validAlert(it.alert)) throw new Error(`Alert "${it.alert}" for "${String(it.text).trim()}" is not a valid time. Use HH:MM, 24-hour (for example 17:30). Nothing was added.`);
        add.push({ text: String(it.text).trim(), alert: it.alert || undefined });
      }
      return view(await editLocal((s) => { for (const it of add) {
        if (s.items.some(i => norm(i.text) === norm(it.text) && !i.done)) continue;
        s.items.push({ key: newKey(s), text: it.text, done: false, alert: it.alert }); } }));
    } },
  { name: 'checklist_set_done', description: 'Tick or untick a checklist item by its key or its text. The matching reminder updates too.',
    inputSchema: { type: 'object', required: ['item', 'done'], properties: { item: { type: 'string', description: 'The item key, or its text' }, done: { type: 'boolean' } } },
    annotations: { title: 'Tick a checklist item', idempotentHint: true },
    run: async (a) => view(await editLocal((s) => {
      const it = findItem(s, a.item);
      it.done = !!a.done; })) },
  { name: 'checklist_remove', description: 'Take an item off today\'s checklist. Its reminder is left in Reminders unless delete_reminder is true.',
    inputSchema: { type: 'object', required: ['item'], properties: { item: { type: 'string', description: 'The item key, or its text' }, delete_reminder: { type: 'boolean' } } },
    annotations: { title: 'Remove a checklist item', destructiveHint: true },
    run: async (a) => {
      let gone;
      const r = await editLocal((s) => { const i = s.items.indexOf(findItem(s, a.item));
        [gone] = s.items.splice(i, 1); delete s.last_synced[gone.key]; });
      // A kept reminder keeps its marker, so the sync knows not to import it back.
      if (a.delete_reminder && gone && gone.reminder_id) await call({ op: 'delete', id: gone.reminder_id });
      return view(r);
    } },
  { name: 'sync_checklist', description: SYNC_DESC, inputSchema: SYNC_SCHEMA,
    annotations: { title: 'Two-way checklist sync' }, run: syncChecklist },
  { name: 'inbox_needs_reply', description: 'List Apple Mail that needs a reply under the inbox setting, and the mail already on the checklist that is still waiting. Reads only; adds nothing.',
    inputSchema: { type: 'object', properties: {} }, annotations: { title: 'Mail that needs a reply', readOnlyHint: true },
    run: async () => {
      const store = loadMail();
      const res = await scanMail({ ...store, tracked: { ...store.tracked } }, true);
      if (res.not_running) return { note: 'Apple Mail is closed. Open it on this Mac and ask again.' };
      const me = new Set((res.me || []).map(a => String(a).toLowerCase()));
      const known = new Set([...((store.known && store.known.addrs) || []), ...(res.sent || []).flatMap(x => (x.to || []).map(inbox.addressOf))]);
      const fresh = inbox.needsReply(res.inbox, { rule: INBOX_RULE, me, known }).map(m => {
        const p = inbox.parseSender(m.sender);
        return { from: p.name || p.address, address: p.address, subject: m.subject, received: m.dateReceived, link: inbox.mailLink(m.messageId), on_checklist: !!store.tracked[inbox.cleanId(m.messageId)] };
      });
      const waiting = Object.values(store.tracked).filter(t => !t.closed && !t.done).map(t => ({ text: t.text, received: t.received, link: t.link }));
      return { rule: INBOX_RULE, inbox_setting: INBOX_ON ? 'on' : 'off', needs_reply: fresh, waiting_on_checklist: waiting, note: res.notes && res.notes.length ? res.notes.join('. ') : undefined };
    } },
  { name: 'sync_status', description: 'When the Reminders sync last ran, whether it stalled and why (Mac asleep or Claude not running), and the inbox settings.',
    inputSchema: { type: 'object', properties: {} }, annotations: { title: 'Sync status', readOnlyHint: true },
    run: async () => {
      const runs = readJson(RUNS_FILE(), {}), m = loadMail();
      return { version: VERSION, list: DEFAULT_LIST, background_sync: SYNC_MINUTES > 0 ? `every ${SYNC_MINUTES} min` : 'off',
        last_sync_at: runs.last_sync_at, last_stall: runs.last_gap ? runs.last_gap.text : undefined,
        inbox: { setting: INBOX_ON ? 'on' : 'off', rule: INBOX_RULE, account: MAIL_ACCOUNT || 'all accounts', lookback_days: INBOX_DAYS,
          last_checked_at: m.last_scan_at, waiting: Object.values(m.tracked).filter(t => !t.closed && !t.done).length } };
    } },
  { name: 'sync_daily_todo', description: 'Same as sync_checklist; kept so setups made with version 1.0 keep working.', inputSchema: SYNC_SCHEMA,
    annotations: { title: 'Two-way checklist sync (1.0 name)' }, run: syncChecklist },
];

// ---------- JSON-RPC over stdio ----------
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // notification
  try {
    if (method === 'initialize') {
      return send({ jsonrpc: '2.0', id, result: { protocolVersion: (params && params.protocolVersion) || '2025-06-18',
        capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'apple-reminders-sync', version: VERSION },
        instructions: `Reads and writes Apple Reminders on this Mac. Default list: "${DEFAULT_LIST}". Smart lists such as "Today" cannot be written to. To keep a checklist and Reminders in step, call sync_checklist and store the returned items and last_synced for the next run.${INBOX_ON ? ' The inbox setting is on: sync_checklist also adds "Reply to ..." items for Apple Mail that needs a reply and ticks them when the person replies.' : ''}` } });
    }
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS.map(({ run, ...t }) => t) } });
    if (method === 'tools/call') {
      const tool = TOOLS.find(t => t.name === params.name);
      if (!tool) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown tool ' + params.name } });
      try {
        const out = await tool.run(params.arguments || {});
        return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(out, null, 1) }] } });
      } catch (e) {
        return send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: String(e.message || e) }] } });
      }
    }
    if (method === 'resources/list') return send({ jsonrpc: '2.0', id, result: { resources: [] } });
    if (method === 'prompts/list') return send({ jsonrpc: '2.0', id, result: { prompts: [] } });
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
  } catch (e) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String(e.message || e) } });
  }
}

// Always listen on stdin, however the host launches this file (Claude Desktop may load it through a wrapper,
// so a require.main check would leave it silent). Tests set REMINDERS_NO_STDIO=1 to import without starting.
if (!process.env.REMINDERS_NO_STDIO) {
  process.stdin.setEncoding('utf8');
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => { line = line.trim(); if (!line) return; let m; try { m = JSON.parse(line); } catch (e) { return; } handle(m); });
  rl.on('close', () => process.exit(0));
  process.stdin.resume();
  process.stderr.write(`apple-reminders-sync ${VERSION} ready (list "${DEFAULT_LIST}", background sync ${SYNC_MINUTES > 0 ? 'every ' + SYNC_MINUTES + ' min' : 'off'}, inbox ${INBOX_ON ? INBOX_RULE : 'off'})\n`);
  try { checkList(DEFAULT_LIST); } catch (e) { process.stderr.write('Setup problem: ' + e.message + '\n'); }
  // Background sync runs only while the client app keeps this server running, and only once the checklist has been used.
  if (SYNC_MINUTES > 0) {
    const tick = () => { if (!fs.existsSync(STATE_FILE)) return;
      syncLocal().catch(e => process.stderr.write('background sync skipped: ' + (e.message || e) + '\n')); };
    setTimeout(tick, 5000).unref();
    setInterval(tick, Math.max(1, SYNC_MINUTES) * 60000).unref();
  }
}
module.exports = { syncChecklist, syncLocal, TOOLS, VERSION, plainError, checkDateTime, _state: { loadState, rollDay, STATE_FILE, loadMail } };

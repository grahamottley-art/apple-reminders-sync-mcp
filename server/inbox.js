// Pure helpers for the inbox feature: which mail needs a reply, whether you've replied,
// and why the sync didn't run for a while. No I/O here, so it can be tested anywhere.
'use strict';
const crypto = require('crypto');

const RULES = ['unread-known', 'unreplied-known', 'unreplied-any'];
const AUTO_LOCAL = /^(no-?reply|do-?not-?reply|donotreply|notifications?|notify|mailer-daemon|postmaster|bounces?|newsletters?|marketing)$|noreply|no-reply/i;

function parseSender(s) {
  const str = String(s || '').trim();
  const m = /^"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(str);
  if (m) return { name: m[1].trim(), address: m[2].trim().toLowerCase() };
  return { name: '', address: str.toLowerCase() };
}
const addressOf = (s) => parseSender(s).address;

// "Re: Fwd: [team] Lunch?" and "lunch?" are the same conversation.
function normSubject(s) {
  let t = String(s || '');
  for (let prev = null; prev !== t;) { prev = t; t = t.replace(/^\s*((re|fw|fwd|aw|wg|sv|antw|tr)(\[\d+\])?\s*:|\[[^\]]*\])\s*/i, ''); }
  return t.toLowerCase().replace(/\s+/g, ' ').trim();
}

const keyFor = (messageId) => 'm' + crypto.createHash('sha1').update(String(messageId)).digest('hex').slice(0, 10);
const cleanId = (id) => String(id || '').trim().replace(/^<|>$/g, '');
// Opens the message in Apple Mail on a Mac.
const mailLink = (messageId) => 'message://%3c' + encodeURIComponent(cleanId(messageId)) + '%3e';

function titleFor(name, address, subject) {
  const who = (name || address || 'someone').replace(/\s+/g, ' ').trim();
  const subj = String(subject || '').replace(/\s+/g, ' ').trim() || '(no subject)';
  const t = `Reply to ${who}: ${subj}`;
  return t.length > 110 ? t.slice(0, 109).trimEnd() + '…' : t;
}

// Senders that name themselves as a system, and subjects that only a system sends.
const AUTO_NAME = /\b(portal|notifications?|alerts?|no.?reply|automated|mailer|system|support team|customer service)\b/i;
const AUTO_SUBJECT = /\b(appointment reminder|reminder:|your (order|receipt|invoice|statement|password|verification|account|subscription|appointment)|verification code|security code|sign-?in|receipt|has shipped|out for delivery)\b/i;

function isAutomatic(address, name, subject) {
  const local = String(address || '').split('@')[0];
  return AUTO_LOCAL.test(local) || AUTO_NAME.test(String(name || '')) || AUTO_SUBJECT.test(String(subject || ''));
}

// msgs: inbox rows from the Mail scan. me, known: Sets of lowercase addresses.
function needsReply(msgs, { rule = 'unread-known', me = new Set(), known = new Set() } = {}) {
  return (msgs || []).filter(m => {
    if (!m || !m.messageId || m.replied || m.bulk) return false;
    const { address: a, name } = parseSender(m.sender);
    if (!a || me.has(a) || isAutomatic(a, name, m.subject)) return false;
    if (rule === 'unread-known') return !m.read && known.has(a);
    if (rule === 'unreplied-known') return known.has(a);
    return true;   // unreplied-any
  });
}

// A reply sent from any app (Gmail on the phone, too) shows up in Sent with the same subject.
function repliedBySent(t, sent) {
  const subj = normSubject(t.subject), after = Date.parse(t.received) || 0;
  return (sent || []).some(s => (s.to || []).some(x => addressOf(x) === t.address)
    && normSubject(s.subject) === subj && (Date.parse(s.dateSent) || 0) > after);
}

// ---------- why the sync stopped for a while ----------
// `pmset -g log` lines look like: "2026-12-04 19:02:11 -0700 Sleep   \tEntering Sleep state due to 'Idle Sleep'..."
function parseSleep(text) {
  const out = [];
  let start = null;
  for (const line of String(text || '').split('\n')) {
    const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})\s+(Sleep|Wake|DarkWake)\s/.exec(line);
    if (!m) continue;
    const t = Date.parse(`${m[1]}T${m[2]}${m[3]}:${m[4]}`);
    if (isNaN(t)) continue;
    if (m[5] === 'Sleep') { if (start === null) start = t; }
    else if (start !== null) { out.push([start, t]); start = null; }
  }
  if (start !== null) out.push([start, Infinity]);
  return out;
}
function asleepMs(intervals, from, to) {
  let ms = 0;
  for (const [a, b] of intervals) ms += Math.max(0, Math.min(b, to) - Math.max(a, from));
  return ms;
}
const when = (t) => new Date(t).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const hrs = (ms) => { const h = ms / 3600000; return h < 1.5 ? `${Math.round(ms / 60000)} minutes` : `${Math.round(h)} hours`; };

// from, to: ms timestamps of the last sync and this one. pmsetText: output of `pmset -g log`, or null if unavailable.
function explainGap(from, to, pmsetText) {
  const gap = to - from;
  const head = `No sync from ${when(from)} to ${when(to)} (${hrs(gap)}).`;
  if (pmsetText == null) return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), text: head };
  const slept = asleepMs(parseSleep(pmsetText), from, to);
  const share = gap > 0 ? slept / gap : 0;
  let why;
  if (share >= 0.6) why = `Your Mac was asleep for ${hrs(slept)} of that time.`;
  else if (slept > 0) why = `Your Mac slept for ${hrs(slept)}; the rest of the time it was awake but Claude, or the task that runs the sync, wasn't running.`;
  else why = 'Your Mac was awake, so Claude, or the task that runs the sync, wasn\'t running.';
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), asleep_ms: slept, text: `${head} ${why}` };
}

module.exports = { RULES, parseSender, addressOf, normSubject, keyFor, cleanId, mailLink, titleFor, isAutomatic, needsReply, repliedBySent, parseSleep, explainGap };

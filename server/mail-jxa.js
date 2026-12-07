// Runs inside macOS osascript (JavaScript for Automation). Reads Apple Mail; never changes anything in it.
// One JSON request in argv[0], one JSON reply out.
// req: { since, sentSince, account?, max?, sentMax?, track?: [messageId] }
function run(argv) {
  var req = JSON.parse(argv[0]);
  var M = Application('Mail');
  // Don't open Mail just to check it: if it's closed, say so and stop.
  if (!M.running()) return JSON.stringify({ running: false });

  var since = new Date(req.since), sentSince = new Date(req.sentSince);
  var want = String(req.account || '').toLowerCase();
  var max = req.max || 60, sentMax = req.sentMax || 300;
  var out = { running: true, accounts: [], me: [], inbox: [], sent: [], track: {}, notes: [] };

  function all(spec, prop, n) {
    try { return spec[prop](); } catch (e) { var a = []; for (var i = 0; i < n; i++) a.push(null); return a; }
  }
  function box(parent, names) {
    for (var i = 0; i < names.length; i++) {
      try { var b = parent.mailboxes.byName(names[i]); b.name(); return b; } catch (e) { /* try the next name */ }
    }
    return null;
  }
  function newestFirst(dates, limit) {
    var idx = [];
    for (var i = 0; i < dates.length; i++) idx.push(i);
    idx.sort(function (x, y) { return (dates[y] ? +dates[y] : 0) - (dates[x] ? +dates[x] : 0); });
    return idx.slice(0, limit);
  }

  // ---- accounts and their inboxes ----
  var boxes = [], accts = [];
  try { accts = M.accounts(); } catch (e) { out.notes.push('Could not list Mail accounts'); }
  for (var i = 0; i < accts.length; i++) {
    var a = accts[i], nm;
    try { nm = a.name(); } catch (e) { continue; }
    try { if (!a.enabled()) continue; } catch (e) { /* older Mail: assume enabled */ }
    if (want && nm.toLowerCase() !== want) continue;
    out.accounts.push(nm);
    try { out.me = out.me.concat(a.emailAddresses()); } catch (e) { /* no addresses listed */ }
    var ib = box(a, ['INBOX', 'Inbox']);
    if (ib) boxes.push({ account: nm, box: ib, ok: false });
    else out.notes.push('No inbox found for the account "' + nm + '"');
  }
  if (want && !out.accounts.length) out.notes.push('No Mail account named "' + req.account + '"');

  // ---- recent inbox messages ----
  for (var b = 0; b < boxes.length; b++) {
    var ms, n;
    try { ms = boxes[b].box.messages.whose({ dateReceived: { _greaterThan: since } }); n = ms.length; }
    catch (e) { out.notes.push('Could not read the inbox of "' + boxes[b].account + '"'); continue; }
    boxes[b].ok = true;
    if (!n) continue;
    var mids = all(ms, 'messageId', n), from = all(ms, 'sender', n), subj = all(ms, 'subject', n),
        recv = all(ms, 'dateReceived', n), read = all(ms, 'readStatus', n), rep = all(ms, 'wasRepliedTo', n);
    var pick = newestFirst(recv, max);
    for (var k = 0; k < pick.length; k++) {
      var j = pick[k];
      var o = { account: boxes[b].account, messageId: mids[j], sender: from[j], subject: subj[j] || '',
        dateReceived: recv[j], read: !!read[j], replied: !!rep[j], bulk: false };
      if (!o.messageId) continue;
      if (!o.replied) {
        // Mailing lists, newsletters and automatic mail carry these headers; people writing to you don't.
        try {
          var h = ms[j].allHeaders() || '';
          // Also catch transactional senders (reminders, receipts, alerts): they go out through mail
          // services that stamp their own headers, even when they leave out the list headers above.
          o.bulk = /^(list-unsubscribe|list-id|precedence:\s*(bulk|list|junk|auto_reply)|auto-submitted:\s*auto|x-auto-response-suppress|feedback-id|x-ses-outgoing|x-mailgun-|x-sg-eid|x-sg-id|x-postmark|x-pm-message-id|x-mandrill|x-mc-user|x-mailchimp|x-campaign|x-sfmc|x-mailer:\s*(sendgrid|mailgun|mailchimp|postmark|amazon ses|hubspot))/im.test(h);
        } catch (e) { /* headers unavailable: leave as not bulk */ }
      }
      out.inbox.push(o);
    }
  }

  // ---- messages we're already following: still in the inbox, and replied to? ----
  var track = (req.track || []).slice(0, 60);
  for (var t = 0; t < track.length; t++) {
    var found = false, replied = false, checked = false;
    for (var b2 = 0; b2 < boxes.length; b2++) {
      if (!boxes[b2].ok) continue;
      try {
        var f = boxes[b2].box.messages.whose({ messageId: track[t] });
        checked = true;
        if (f.length > 0) { found = true; try { replied = !!f[0].wasRepliedTo(); } catch (e) { /* unknown */ } break; }
      } catch (e) { /* this inbox couldn't be searched */ }
    }
    if (checked) out.track[track[t]] = { found: found, replied: replied };
  }

  // ---- what you've sent: who you write to, and replies sent from any app ----
  function readSent(sb) {
    var ss = sb.messages.whose({ dateSent: { _greaterThan: sentSince } });
    var n2 = ss.length;
    if (!n2) return true;
    var dates = all(ss, 'dateSent', n2), subs = all(ss, 'subject', n2);
    var pick2 = newestFirst(dates, sentMax);
    for (var q = 0; q < pick2.length; q++) {
      var p = pick2[q], to = [];
      try { to = to.concat(ss[p].toRecipients.address()); } catch (e) { /* none */ }
      try { to = to.concat(ss[p].ccRecipients.address()); } catch (e) { /* none */ }
      out.sent.push({ to: to, subject: subs[p] || '', dateSent: dates[p] });
    }
    return true;
  }
  var sentOk = false;
  try { sentOk = readSent(M.sentMailbox()); } catch (e) { sentOk = false; }
  if (!sentOk) {
    for (var s = 0; s < accts.length; s++) {
      var acc = accts[s];
      try { if (want && acc.name().toLowerCase() !== want) continue; } catch (e) { continue; }
      var sb = box(acc, ['Sent Mail', '[Gmail]/Sent Mail', 'Sent Messages', 'Sent', 'Sent Items']);
      if (!sb) continue;
      try { readSent(sb); sentOk = true; } catch (e) { /* try the next account */ }
    }
  }
  if (!sentOk) out.notes.push('Could not read your Sent mailbox, so replies sent outside Apple Mail may be missed');
  return JSON.stringify(out);
}

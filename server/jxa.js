// Runs inside macOS osascript (JavaScript for Automation). One JSON request in argv[0], one JSON reply out.
function run(argv) {
  var req = JSON.parse(argv[0]);
  var R = Application('Reminders');

  function findList(name) {
    var ls = R.lists.whose({ name: name });
    if (ls.length === 0) throw new Error('No Reminders list named "' + name + '"');
    return ls[0];
  }
  function bulk(spec, prop, n) {
    try { return spec[prop](); } catch (e) { var a = []; for (var i = 0; i < n; i++) a.push(null); return a; }
  }
  function d(v) { return v ? new Date(v) : null; }
  function dump(rs, withList) {
    var ids = rs.id(); var n = ids.length;
    var names = bulk(rs, 'name', n), body = bulk(rs, 'body', n), comp = bulk(rs, 'completed', n),
        cre = bulk(rs, 'creationDate', n), mod = bulk(rs, 'modificationDate', n),
        cd = bulk(rs, 'completionDate', n), rmd = bulk(rs, 'remindMeDate', n), due = bulk(rs, 'dueDate', n);
    var out = [];
    for (var j = 0; j < n; j++) {
      var o = { id: ids[j], name: names[j], body: body[j] || '', completed: !!comp[j],
        creationDate: cre[j], modificationDate: mod[j], completionDate: cd[j],
        remindMeDate: rmd[j], dueDate: due[j] };
      if (withList) { try { o.list = R.reminders.byId(ids[j]).container().name(); } catch (e) {} }
      out.push(o);
    }
    return out;
  }

  switch (req.op) {
    case 'lists': {
      var names = R.lists.name();
      var counts = [];
      for (var i = 0; i < names.length; i++) {
        try { counts.push(R.lists[i].reminders.whose({ completed: false }).length); } catch (e) { counts.push(null); }
      }
      return JSON.stringify(names.map(function (n, i) { return { name: n, open: counts[i] }; }));
    }
    case 'ensure': {
      if (R.lists.whose({ name: req.list }).length > 0) return JSON.stringify({ list: req.list, created: false });
      var nl = R.List({ name: req.list });
      R.lists.push(nl);
      return JSON.stringify({ list: req.list, created: true });
    }
    case 'read':
      return JSON.stringify(dump(findList(req.list).reminders, false));
    case 'search': {
      // Search list by list: an app-wide "whose" query fails on some macOS versions.
      var q = String(req.query).toLowerCase(), found = [], lim = req.limit || 50;
      var lnames = R.lists.name();
      for (var li = 0; li < lnames.length && found.length < lim; li++) {
        var rows;
        try { rows = dump(R.lists[li].reminders, false); } catch (e) { continue; }
        for (var k = 0; k < rows.length && found.length < lim; k++) {
          if (String(rows[k].name || '').toLowerCase().indexOf(q) < 0) continue;
          if (req.completed !== undefined && rows[k].completed !== !!req.completed) continue;
          rows[k].list = lnames[li]; found.push(rows[k]);
        }
      }
      return JSON.stringify(found);
    }
    case 'add': {
      var L = findList(req.list);
      var props = { name: req.title };
      if (req.notes) props.body = req.notes;
      if (req.remindAt) props.remindMeDate = d(req.remindAt);
      if (req.dueDate) props.dueDate = d(req.dueDate);
      var r = R.Reminder(props);
      L.reminders.push(r);
      if (req.completed) r.completed = true;
      return JSON.stringify({ id: r.id() });
    }
    case 'update': {
      var r2 = R.reminders.byId(req.id);
      if ('title' in req) r2.name = req.title;
      if ('notes' in req) r2.body = req.notes || '';
      if ('remindAt' in req) r2.remindMeDate = req.remindAt ? d(req.remindAt) : null;
      if ('dueDate' in req) r2.dueDate = req.dueDate ? d(req.dueDate) : null;
      if ('completed' in req) r2.completed = !!req.completed;
      return JSON.stringify({ id: r2.id(), name: r2.name(), completed: r2.completed() });
    }
    case 'delete': {
      var r3 = R.reminders.byId(req.id);
      var nm = r3.name();
      R.delete(r3);
      return JSON.stringify({ id: req.id, name: nm, deleted: true });
    }
  }
  throw new Error('Unknown op ' + req.op);
}

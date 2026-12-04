// Helper for the concurrency test: one "copy" of the server adding the same item and syncing.
'use strict';
process.env.REMINDERS_NO_STDIO = '1';
const srv = require('../server/index.js');
const tool = (n) => srv.TOOLS.find(t => t.name === n);
(async () => {
  await tool('checklist_add').run({ items: ['Wash the dog'] });
  await tool('checklist_get').run({});
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });

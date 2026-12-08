# Changelog

## 1.4.2
Fixes from a thorough test run by Curt (cubdavid, issue #1). Thank you.
- Invalid dates and times (like "banana" or 2026-02-30T25:00) are refused with a clear message instead of being saved as 1904-01-01. This covers add_reminder, update_reminder and the day passed to sync_checklist.
- An alert that isn't a real time (like 25:99) is refused when you add the item. If an alert can't be used because its time has passed, the checklist says so instead of showing it as set.
- Two checklist items with the same key are refused, so no reminder ends up untracked.
- Items that are only spaces are skipped instead of becoming blank reminders.
- Renaming a reminder in Reminders now carries over to the checklist, and renaming a checklist item carries over to Reminders. Whichever side changed since the last sync wins.
- If an item's text matches another item's key (an item called "c2", say), Claude is asked to use the key instead of ticking the wrong item.
- Errors from Reminders are in plain words ("No reminder with that id") and no longer show the extension's folder on your Mac.
- New issues from testers get an automatic thank-you that asks for anything the report left out.

## 1.4.1
- Mail from reminder and receipt services, system senders ("... Portal", "Notifications") and subjects like "appointment reminder" or "your receipt" no longer count as needing a reply.

## 1.4.0
- New, optional: mail that needs a reply becomes a reminder and a checklist item ("Reply to Maya Ortiz: Saturday plans"), with a link that opens the message in Apple Mail. It ticks itself when you reply (from Mail or any other app), or archive or delete the message. Turn it on with the new setting "Turn mail that needs a reply into reminders".
- Pick which mail counts: unread mail from people you've written to (default), any unanswered mail from them, or any unanswered mail. Newsletters, mailing lists and no-reply senders are left out. You can also limit it to one Mail account and set how many days back to look.
- Reads Apple Mail on your Mac only while Mail is open, and changes nothing in it. No Google sign-in.
- When the sync hasn't run for more than 90 minutes, the next result says so and why: your Mac was asleep (from its sleep log) or Claude wasn't running.
- New tools: `inbox_needs_reply` (what's waiting on you, read only) and `sync_status` (last sync and last stall).

## 1.3.0
- Reminders no longer show a technical tag in their notes. The link between each reminder and its checklist item is kept in a small file on your Mac instead.
- Tags written by earlier versions are removed automatically on the next sync. Notes you write yourself are left alone.

## 1.2.2
- Fix: reminders could be added twice when more than one copy of the extension was running (for example Claude Desktop and Cowork, or two app windows). Syncs now take turns across every copy.
- Duplicates already created this way are cleaned up on the next sync, keeping the one that was ticked.

## 1.2.1
- Fix: a synced reminder deleted on iPhone, Mac or by another app now leaves the checklist instead of being recreated on the next sync.
- The plugin's server is named apple-reminders-sync, so it can't be confused with other Reminders connectors.

## 1.2.0
- Also packaged as a Claude plugin ("Reminders Sync") for Claude Code and Cowork, with a skill that guides Claude.
- Published privacy policy.

## 1.1.2
- Fix: search_reminders reads each list the same way get_reminders does, so it works on every Mac.
- Errors from the Reminders app now say what went wrong instead of "Command failed".

## 1.1.1
- Fix: search_reminders now works on all macOS versions (searches list by list).

## 1.1.0
- Built-in daily checklist (`checklist_get`, `checklist_add`, `checklist_set_done`, `checklist_remove`) synced in the background.
- Choose the sync interval at install (default every minute; 0 turns it off).
- Unfinished items carry over to the next day (optional).
- Smart lists such as "Today" are refused with a clear explanation; the target list is created if missing.
- New tools: `search_reminders`, `create_reminder_list`, `delete_reminder`; due dates in `update_reminder`.
- `sync_daily_todo` renamed `sync_checklist` (old name still works); reminders tagged by 1.0 still match.

## 1.0.1
- Fix: the server now answers when Claude Desktop launches it through its wrapper.

## 1.0.0
- First release: read, add, tick and edit reminders; two-way checklist sync.

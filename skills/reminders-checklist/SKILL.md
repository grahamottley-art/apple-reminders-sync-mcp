---
name: reminders-checklist
description: Use when the person asks about their to-do list, checklist or Apple Reminders on a Mac, such as what's left today, adding tasks, ticking things off, or what they completed on their iPhone.
---

# Working with Apple Reminders through Reminders Sync

The Reminders Sync tools talk to the Reminders app on this Mac. iCloud carries every change to the person's iPhone, iPad and Apple Watch.

- For "what's on my list today" or "what did I tick off", call `checklist_get`. It syncs with Reminders first, so ticks made on the phone are included.
- To add tasks, call `checklist_add`. Give an `alert` time (HH:MM, 24-hour) when the task has a natural time, so the phone reminds them and the task shows in their Today view.
- To tick or untick, call `checklist_set_done` with the item's key or text.
- For reminders outside the daily checklist, use `search_reminders`, `get_reminders`, `add_reminder`, `update_reminder` and `set_reminder_completed`.
- Prefer completing a reminder over deleting it. Only call `delete_reminder` when the person asked for deletion, and confirm first.
- Never target a smart list (Today, Scheduled, All, Flagged, Completed, Assigned to Me): apps can't write to them. If a tool reports a smart-list error, explain that and suggest a regular list.
- Checklist items with `source: "mail"` (or `from_mail`) are emails waiting on a reply. They tick themselves when the person replies or archives the message; ticking one by hand means they've dealt with it.
- For "which emails do I owe replies to", call `inbox_needs_reply`. If it says the inbox setting is off, tell them where to turn it on (the extension's settings in Claude Desktop) rather than reading their mail another way.
- If a sync result has a `stall` line, pass it on: it says when the sync stopped and why (Mac asleep, or Claude not running). `sync_status` shows the last one.
- If a tool says macOS blocked access, tell the person to allow Claude under System Settings > Privacy & Security > Automation (and > Reminders). For mail, the switch is Mail under Automation.

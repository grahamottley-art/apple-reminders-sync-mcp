<p align="center"><img src="icon.png" width="120" alt="Apple Reminders Sync icon: a checklist with colored asterisk bullets and a two-way sync badge"></p>

# Apple Reminders Sync for Claude

**Two-way sync between Claude and Apple Reminders on your Mac, iPhone, iPad and Apple Watch.** Tick a task on your phone and Claude sees it. Ask Claude to add a task and your phone reminds you. One-click install, no account, no API keys, nothing to configure by hand.

Apple Reminders Sync is a free, open-source [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server and Claude Desktop extension for macOS. It works in Claude Desktop, Claude Code and any other MCP client.

[**Download the installer (.mcpb)**](https://github.com/grahamottley-art/apple-reminders-sync-mcp/releases/latest) · [Website](https://grahamottley-art.github.io/apple-reminders-sync-mcp/) · [Send feedback](https://github.com/grahamottley-art/apple-reminders-sync-mcp#feedback)

---

## Why this one

Most Apple Reminders MCP servers let Claude add, list and delete reminders. This one does that too, and adds the part that's usually missing: **keeping a Claude to-do list and a Reminders list in step, in both directions, automatically.**

| | Typical Reminders MCP server | Apple Reminders Sync |
|---|---|---|
| Add, read, search, edit, complete, delete reminders | Yes | Yes |
| Two-way sync of a checklist (ticks flow both ways) | No | **Yes** |
| Background sync, as often as every minute | No | **Yes, you choose the interval** |
| Reminders added on iPhone show up in Claude | No | **Yes** |
| Unfinished items carry over to the next day | No | **Yes (optional)** |
| Guards against smart lists like "Today" | No | **Yes, with a clear message** |
| Install | Edit a JSON config file | **Double-click** |
| Dependencies | npm or Python packages | **None** |

## Install

### Claude Desktop (one click)

1. Download **`apple-reminders-sync.mcpb`** from the [latest release](https://github.com/grahamottley-art/apple-reminders-sync-mcp/releases/latest).
2. Double-click it. Claude Desktop opens the install screen.
3. Answer three setup questions (below) and click **Install**.
4. The first time Claude uses it, macOS asks whether Claude can control Reminders. Click **OK**.

If the extension shows "Unable to connect", open **Settings > Extensions** in Claude Desktop and turn on **Use built-in Node.js**.

### Claude Code and Cowork (plugin)

This repository is also a Claude plugin named **Reminders Sync**. In Claude Code:

```bash
claude plugin marketplace add grahamottley-art/apple-reminders-sync-mcp
claude plugin install reminders-sync@apple-reminders-sync
```

The plugin asks the same three setup questions. Its local server runs in Claude Code and in Cowork sessions on your Mac; for regular Claude chat, use the one-click installer above.

### Claude Code (manual)

```bash
git clone https://github.com/grahamottley-art/apple-reminders-sync-mcp.git
claude mcp add -s user apple-reminders-sync -e DEFAULT_LIST=Claude -- node "$PWD/apple-reminders-sync-mcp/server/index.js"
```

### Other MCP clients (Cursor, Windsurf, Zed and others)

```json
{
  "mcpServers": {
    "apple-reminders-sync": {
      "command": "node",
      "args": ["/path/to/apple-reminders-sync-mcp/server/index.js"],
      "env": { "DEFAULT_LIST": "Claude", "SYNC_INTERVAL_MINUTES": "1" }
    }
  }
}
```

Requires macOS and Node.js 18 or newer (Claude Desktop includes its own).

## The three setup questions

| Question | Default | What to answer |
|---|---|---|
| **Reminders list to sync with** | `Claude` | The name of a **regular** list. It's created if it doesn't exist. |
| **Sync every (minutes)** | `1` | `1` syncs as often as possible. Use a bigger number to sync less often, or `0` to sync only when Claude reads or changes the checklist. |
| **Carry unfinished items to the next day** | On | Off starts every day with an empty checklist. |

### Why not the "Today" list?

**Today, Scheduled, All, Flagged, Completed and Assigned to Me are smart lists.** They're saved searches, not real lists, so no app can add reminders to them. This is the most common reason Reminders automations fail without an error. Apple Reminders Sync refuses those names and tells you why.

To have Claude's tasks appear in **Today** anyway, give them an alert time (Claude can do this for you). Reminders shows anything due today in the Today view automatically.

## What you can ask Claude

- "What's on my checklist today?"
- "Add 'call the plumber at 2pm' and 'renew passport' to my checklist."
- "What did I tick off on my phone this morning?"
- "Move everything I didn't finish yesterday into today."
- "Search my reminders for 'dentist'."
- "Make a Reminders list called Groceries and add milk, eggs and coffee."
- "Every morning, build my checklist from my calendar." (with a scheduled task in Claude)

## Tools

| Tool | What it does |
|---|---|
| `checklist_get` | Today's checklist, synced with Reminders first |
| `checklist_add` | Add items; they become reminders, with optional alert times |
| `checklist_set_done` | Tick or untick an item by key or text |
| `checklist_remove` | Take an item off the checklist (optionally delete its reminder) |
| `list_reminder_lists` | Your lists and how many open reminders each has |
| `get_reminders` | Read a list, open or completed |
| `search_reminders` | Find reminders by title across all lists |
| `create_reminder_list` | Create a list |
| `add_reminder` | Add a reminder with an alert time and due date |
| `set_reminder_completed` | Tick or untick a reminder |
| `update_reminder` | Change title, notes, alert or due date |
| `delete_reminder` | Delete a reminder (marked destructive, so Claude asks first) |
| `sync_checklist` | Two-way sync for a checklist you keep somewhere else (a Claude page, a doc, a note, a file) |

## How the sync works

- The extension remembers which reminder belongs to which checklist item in a small file on your Mac, so your reminders stay clean: no tags or codes in their notes.
- **Whichever side changed since the last sync wins.** Tick on your phone and the checklist updates. Untick in Claude and the reminder reopens. On the very first sync, a tick on either side counts.
- Reminders you add to the synced list that day are pulled onto the checklist.
- Deleting a synced reminder (or moving it to another list) takes it off the checklist; it isn't recreated.
- A reminder with the same title made that day is linked instead of duplicated.
- The background timer runs only while Claude Desktop is open and your Mac is awake. Nothing is lost when it isn't: the next sync catches up.

## Privacy Policy

- **Data collection:** everything runs on your Mac. The extension reads and writes the Reminders app through macOS automation (`osascript`) only when Claude calls a tool or the background sync runs. No server, account, analytics or telemetry.
- **Usage and storage:** reminder details go to Claude only as tool results. The checklist and sync state are stored at `~/Library/Application Support/apple-reminders-sync/checklist.json`. Which reminder belongs to which checklist item is kept in `links.json` in the same folder.
- **Third-party sharing:** none. Reminders sync between your devices through iCloud as usual.
- **Data retention:** the checklist file holds the current day (plus carried-over items). Delete it or uninstall to remove it.
- **Contact:** [open an issue](https://github.com/grahamottley-art/apple-reminders-sync-mcp/issues).

Full policy: [grahamottley-art.github.io/apple-reminders-sync-mcp/privacy.html](https://grahamottley-art.github.io/apple-reminders-sync-mcp/privacy.html)

## Troubleshooting

- **"macOS blocked access to Reminders"**: open **System Settings > Privacy & Security > Automation**, find Claude and turn on **Reminders**. Also check **Privacy & Security > Reminders**.
- **"Unable to connect" or stuck on "starting"**: turn on **Use built-in Node.js** in Claude Desktop's extension settings, then reinstall the extension.
- **Nothing syncs overnight**: your Mac was asleep or Claude was closed. It catches up on the next run.
- **Works on Windows?** No. Apple Reminders automation exists only on macOS. Your iPhone and iPad stay in sync through iCloud.

## FAQ

**Does it work with iPhone Reminders?** Yes. It writes to the Reminders app on your Mac, and iCloud syncs it to your iPhone, iPad and Apple Watch.

**Does it need the Mac to be on?** Yes, for syncing. Your reminders themselves live in iCloud and keep working everywhere.

**Is it an official Apple or Anthropic product?** No. It's an independent open-source project. Apple and Reminders are trademarks of Apple Inc.; Claude is a trademark of Anthropic.

**Can I sync more than one list?** The built-in checklist uses one list. `sync_checklist` takes any list name, so Claude can keep other checklists in sync with other lists.

## Feedback

Using it? I'd love to hear how it goes.

- [Report a problem](https://github.com/grahamottley-art/apple-reminders-sync-mcp/issues/new?template=bug_report.yml)
- [Suggest an idea](https://github.com/grahamottley-art/apple-reminders-sync-mcp/issues/new?template=feature_request.yml)
- If it's useful to you, a star on GitHub helps other people find it.

## Development

```bash
npm test            # runs without a Mac, using a JSON file in place of Reminders
npm run pack        # builds apple-reminders-sync.mcpb
```

Zero dependencies: `server/index.js` (MCP over stdio and the sync logic) and `server/jxa.js` (the Reminders bridge).

## License

MIT © Graham Ottley

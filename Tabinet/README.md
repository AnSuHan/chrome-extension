# Tabinet

**Tab + Cabinet** — group, save, and restore your tabs. A Safari-style tab-group
manager for Chrome (Manifest V3).

Current version: **1.2.1** — see [CHANGELOG.md](CHANGELOG.md) for the release
history and known limitations.

## What it does

Two surfaces: a **docked side panel** for everyday use, and a **full-page editor**
for detailed changes.

**Side panel** — the Safari-style sidebar. **Click the toolbar icon to dock it**
on the side of the browser; the page you're browsing stays usable on the other
side.

- **Save window** — snapshots every http(s) tab in the current window as a
  named, colored group.
- **Save group** — snapshots only the tabs in the active tab's Chrome tab group,
  keeping its name and color.
- **New group** (`+`) — create an empty group to fill.
- **Browse & open** — each saved group expands to show its tabs. **Click a tab to
  open it** in the current window; **Open all** loads the whole group as the
  window's **active workspace** (the previous tabs are saved back into their own
  group first, then closed). The **Open tabs** header shows a *Viewing &lt;group&gt;*
  badge, and the active group is highlighted with a *Reopen* button.
- **Live workspace sync** — while a group is the active workspace, browsing in it
  (navigating, opening, closing, reordering tabs) is mirrored straight back into
  the saved group, so it always reflects where you actually are — including the
  URL a login flow lands on. Close *all* of a workspace's tabs and Tabinet brings
  back another workspace that is still loaded in the window, if there is one —
  it never opens a saved group you didn't ask for.
- **Rename / recolor inline** — **double-click a group's name** (or click the ✎)
  to rename it right in the sidebar; **click the color dot** for a quick palette.
- **Edit tabs right in the list**:
  - **+ Add current tab** — append the page you're on to a group.
  - **×** — delete a tab.
  - **drag ⋮⋮** — reorder tabs within a group, or drop onto another group's
    header to **move** the tab there.
- **✎** (top-right) opens the full editor (rename, recolor, JSON, sync). The
  panel updates live as groups change (saves, edits, sync from another device).

**Editor** — a two-pane editor (open via the panel's ✎ or the extension's
Options):

- **Left sidebar** — the list of all groups. Click to select, **+ New group** to
  create, drag the ⠿ handle to **reorder**, hover for delete (×). The colored dot
  and count mirror each group.
- **Right pane** — the selected group's tabs:
  - **Edit** each tab's title and URL inline; **↗** opens it in a new tab.
  - **Reorder** tabs by dragging the ⋮⋮ handle.
  - **Move a tab to another group** by dragging it onto that group in the sidebar.
  - **+ Add tab** appends a new blank tab; **×** removes one.
  - Rename / recolor / **Restore** / delete the group from the header.
- **Save JSON / Load JSON** (sidebar footer) — export all groups to a `.json`
  file, and load one back in either **Merge** (append) or **Replace all** mode.
- **Sync across devices** — toggle to move storage from this device to your
  Google account so groups appear on every Chrome you're signed into.
- **Keep workspaces live in the background** (on by default) — the workspace
  you switch away from keeps running as a Chrome tab group, so
  switching back is instant — but Chrome lists every live tab group in the
  **bookmarks bar**. Turn it off and Tabinet creates no tab groups at all:
  nothing shows up in the bookmarks bar (or the tab strip), and workspaces
  reopen — pre-warmed — when you switch back. Each group's header has a
  **Default / Keep live / Close on switch** selector to override it per
  workspace.

- **Auto-save where tabs navigate** (on by default) — when a tab in the active
  workspace goes somewhere new, the saved workspace follows it, so it reopens
  where you left off. Off, every saved tab keeps the URL it was saved with.
- **Auto-save tabs you add or close** (on by default) — tabs you open or close
  in the active workspace are added to / removed from the saved workspace. Off,
  the workspace keeps the number of tabs you saved it with; the option above
  still records where those tabs go. Turn both off and a saved workspace is
  frozen until you save over it deliberately.
- **Pre-load tabs when a workspace opens** (on by default) — opening a
  workspace loads all of its tabs in the background, a few at a time, inside
  that one window. By the time you click a tab it is already on its real,
  rendered page, so there is no cold load at the moment you click. Turn it off
  and tabs stay unloaded until you click them (lighter on memory) — they are
  still network-warmed, so the click is quicker than a cold start. Only tabs
  that are actually open are touched; nothing is requested for a workspace that
  isn't open.

  The bookmarks-bar row is Chrome's own feature, so no extension can hide it:
  to remove it entirely, right-click the bookmarks bar and uncheck **Show tab
  groups**. Chips left over from earlier sessions stay until you right-click
  and delete them once.

- **Language** — English, 한국어 or 日本語. *Auto* (the default) follows
  Chrome's language; changing it redraws every open Tabinet page at once.
- **Version & release notes** — the version link at the bottom of the editor's
  sidebar (or **ⓘ** in the side panel) opens a page with the installed version
  and the full release history.

**No pile-ups.** Tabinet works hard not to multiply groups:

- Switching away from a window that has no saved workspace keeps its unsaved
  tabs in **one** shared *Backup (unsaved tabs)* group — tabs already saved in
  some group are skipped, and nothing is added twice.
- **Save window** saves only the tabs you can see, and says *already saved*
  instead of storing an identical copy.
- After a browser restart Chrome restores each live workspace's tab group under
  a new id. Tabinet re-attaches those groups to their saved workspaces by title
  (and merges a duplicate copy back into one), so switching reuses them instead
  of opening each workspace again. Groups whose title matches no saved
  workspace are yours and are never touched.

By default everything is stored locally via `chrome.storage.local`; nothing
leaves the browser. JSON files are the explicit save/backup format.

### Storage & sync

Groups are stored **sharded** — an index of ids plus one item per group — so
each item stays small. This matters for the sync backend.

| Backend | Where | Limits |
|---------|-------|--------|
| `chrome.storage.local` (default) | this device only | large (~5 MB) |
| `chrome.storage.sync` (opt-in) | your Google account, all devices | small: ~100 KB total, ~8 KB per group |

Because sync is small, enabling it can fail if you have a lot of groups/tabs —
Tabinet catches the quota error, keeps your data on `local`, and tells you. For
large or long-term backups, prefer **Save JSON**.

## Project structure

```
Tabinet/
├── manifest.json              # MV3 manifest (side_panel, options_page, worker)
├── README.md
├── icons/                     # icon16/48/128.png
├── _locales/                  # en / ko / ja message catalogs (UI + manifest)
└── src/
    ├── background/
    │   └── service-worker.js  # opens the side panel; save/restore tab operations
    ├── about/                 # version & release-notes page
    ├── lib/
    │   ├── storage.js         # sharded persistence (local/sync) + edit/reorder/import
    │   ├── i18n.js            # loads the chosen language's catalog; t() / applyI18n()
    │   └── changelog.js       # release notes shown on the version page
    ├── sidepanel/
    │   ├── sidepanel.html     # docked sidebar (default surface)
    │   ├── sidepanel.css      # sidebar styles (light + dark)
    │   └── sidepanel.js       # browse groups, open tabs, quick save
    └── manager/
        ├── manager.html       # full-page two-pane editor (options_page)
        ├── manager.css        # editor styles (light + dark)
        └── manager.js         # create / rename / recolor / reorder / edit / move / JSON
```

## Load it in Chrome (development)

Requires Chrome 114+ (Side Panel API).

1. Open `chrome://extensions`.
2. Toggle **Developer mode** (top-right).
3. Click **Load unpacked** and select the `Tabinet/` folder.
4. Pin the Tabinet icon. **Click it to open the docked side panel.**

## Permissions

| Permission  | Why |
|-------------|-----|
| `tabs`      | Read the current window's tabs and open/create tabs. |
| `tabGroups` | Read/bundle tabs into a named, colored Chrome tab group. |
| `storage`   | Persist saved groups (local and, if enabled, sync). |
| `downloads` | Write the JSON file when you Save your groups. |
| `sidePanel` | Show the docked sidebar and open it from the toolbar icon. |
| host access (`http`/`https`) | Pre-warm a workspace's pages when you switch to it (the network side of the pre-load above), so clicking a tab opens an already-signed-in page almost instantly. Tabinet only requests pages of tabs you have open; nothing is sent anywhere. |

## Roadmap

- [x] Save the *current* Chrome tab group (not just the whole window)
- [x] Export / import groups as JSON files (Merge / Replace)
- [x] Create empty groups; recolor groups
- [x] Drag-to-reorder groups; move tabs between groups
- [x] Edit tabs within a group (title/url/order/add/remove)
- [x] Optional sync via `chrome.storage.sync`
- [x] Docked side panel: browse groups & open tabs in the live window

## Monorepo note

This folder is one of several Chrome extensions in this repository. Each
extension lives in its own top-level folder and is loaded independently.

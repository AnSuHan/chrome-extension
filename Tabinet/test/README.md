# Tabinet tests

No dependencies, no build step:

```sh
node test/run.mjs
```

The suites exercise the real code in `src/` against `fake-chrome.mjs`, a small
stand-in for the Chrome extension APIs Tabinet uses — tabs open, placeholder
pages connect their port, navigations complete, events fire.

| suite | covers |
|---|---|
| `hydrate.test.mjs` | `src/background/hydrate.js` — background loading: order, pacing (≤3 at once), the port → message → `tabs.update` fallback chain, cancellation, closed tabs, the 60-tab cap. |
| `lazy.test.mjs` | `src/lazy/lazy.js` — how a placeholder leaves the placeholder: the port signal, `replace()` (no Back entry), the message fallback, and the click/visible path. |
| `snapshot.test.mjs` | `src/lib/storage.js` — the two auto-save switches: what `mergeTabs` writes for each of the four combinations. |
| `groups.test.mjs` | Groups must not pile up: one shared backup group (de-duplicated, already-saved tabs skipped), *Save window* duplicates and hidden workspaces, and re-attaching / merging tab groups Chrome restores after a restart. |
| `tabs.test.mjs` | No tabs nobody asked for: closing or deleting the workspace on screen opens nothing new, a renamed workspace's live group is renamed too (so a restart re-attaches it), the editor's *Open* doesn't stack duplicates, and two windows switching at once keep their bookkeeping. |
| `worker.test.mjs` | `src/background/service-worker.js` end to end, driven by a `RESTORE_GROUP` message: every tab opens **and loads** in one window, nothing is requested for a workspace that isn't open, switching away cancels the old workspace's loading, and the "Pre-load tabs" setting turns it all off. Also drives live sync (navigate a tab, open one, close one) through each auto-save combination, including the save a closing workspace does. |

Like Chrome, the fake delivers `tabs.onRemoved` and `storage.onChanged` as a
later task, not inside the call that caused them.

`test/.tmp/` is a staged copy of `src/` (see the header of `run.mjs`); it is
rebuilt on every run and git-ignored.

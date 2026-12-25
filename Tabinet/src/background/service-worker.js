/**
 * Tabinet — background service worker (Manifest V3, module).
 *
 * Owns tab capture / restore and Safari-style workspace switching so the UI
 * stays thin. The side panel / editor talk to the worker via
 * chrome.runtime.sendMessage. Also wires the toolbar icon to the side panel.
 *
 * Workspace model — native tab groups (no reload, nothing leaks into Alt+Tab):
 *   Each loaded workspace lives as a NATIVE Chrome tab group INSIDE the window.
 *   The active workspace's group is expanded; every other loaded workspace's
 *   group is collapsed, so its tabs are hidden (only a chip remains) but stay
 *   fully loaded. Switching just collapses the current group and expands the
 *   target's — the tabs are never closed, so there is zero reload and no extra
 *   browser window (which would otherwise show up in Alt+Tab / the taskbar).
 *   A per-window LRU cap bounds how many workspaces stay loaded at once so
 *   memory can't grow without limit; evicted ones reopen lazily on return.
 *
 *   Whenever a workspace comes into view, its still-unloaded (placeholder) tabs
 *   are loaded from here, ahead of the user and a few at a time — see
 *   src/background/hydrate.js — so every tab is already on its real, rendered
 *   page by the time it is clicked; there is no cold load at click time. Tabs
 *   past the hydration cap fall back to a network pre-warm (prewarm.js), which
 *   at least gets their session, DNS/TLS and document cache ready.
 *
 *   Staying live costs visibility: Chrome lists every live tab group in the
 *   bookmarks bar. So "stay live" is a setting — global, with a per-workspace
 *   override (storage.js resolveKeepLoaded). A workspace that doesn't stay live
 *   never becomes a tab group at all: its tabs are plain tabs while you're in
 *   it, and are saved and closed when you switch away, leaving nothing behind.
 */

import { HYDRATE_LIMIT, cancelHydrate, hydrateTabs } from "./hydrate.js";
import { cancelWarm, warmUrls } from "./prewarm.js";
import { initI18n, t } from "../lib/i18n.js";
import {
  addGroup,
  getGroups,
  getSettings,
  importGroups,
  mergeTabs,
  removeGroup,
  renameGroup,
  resolveAutoSave,
  resolveKeepLoaded,
  updateGroup,
} from "../lib/storage.js";

// Clicking the toolbar icon opens Tabinet's side panel (Safari-style sidebar).
function enableSidePanelOnAction() {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((e) => console.error("Tabinet setPanelBehavior:", e));
}
enableSidePanelOnAction();
chrome.runtime.onInstalled.addListener(enableSidePanelOnAction);

const isSavable = (tab) => tab.url && /^https?:/.test(tab.url);

/**
 * Capture what the current window SHOWS into a saved group.
 *
 * Only visible tabs count: ungrouped ones and those in expanded groups. Tabs in
 * a collapsed group belong to another (background) workspace — folding them in
 * made every "Save window" a merged copy of all loaded workspaces. Tabs still
 * on the lazy placeholder are saved under their real url.
 *
 * Returns:
 *  - { status: "duplicate", group } the same set of urls is already saved
 *  - { status: "empty" }            nothing savable is on screen
 *  - { status: "saved", group }     a new group was saved
 *
 * Saving an unchanged window twice used to add a second identical group every
 * time; now the existing one is reported instead.
 */
async function saveCurrentWindow({ name, color, windowId } = {}) {
  if (windowId == null) {
    const win = await chrome.windows.getCurrent().catch(() => null);
    windowId = win?.id;
  }
  if (windowId == null) return { status: "empty" };
  const snap = snapshotTabs(await visibleTabs(windowId));
  if (!snap.length) return { status: "empty" };
  const key = tabsKey(snap);
  const dup = (await getGroups()).find((g) => tabsKey(g.tabs) === key);
  if (dup) return { status: "duplicate", group: dup };
  await initI18n();
  const group = await addGroup({
    name: name || t("defaultWindowGroupName", new Date().toLocaleDateString()),
    color,
    tabs: snap,
  });
  return { status: "saved", group };
}

/** The tabs a window shows: ungrouped ones plus those in expanded groups. */
async function visibleTabs(windowId) {
  const all = await chrome.tabs.query({ windowId }).catch(() => []);
  const collapsed = new Set(
    (await chrome.tabGroups.query({ windowId, collapsed: true }).catch(() => [])).map(
      (g) => g.id,
    ),
  );
  return all.filter((tab) => !collapsed.has(tab.groupId));
}

/** Do two tab lists hold the same urls in the same order? (skips no-op writes) */
function sameTabs(a = [], b = []) {
  return (
    a.length === b.length &&
    a.every((t, i) => (t.url ?? "") === (b[i].url ?? ""))
  );
}

/** A stable key for a group's tabs (order-independent set of urls). */
function tabsKey(tabs) {
  return tabs
    .map((t) => t.url ?? "")
    .sort()
    .join("\n");
}

/**
 * Capture only the tabs in the active tab's Chrome tab group.
 *
 * Returns:
 *  - { status: "no-group" }        active tab is not part of a group
 *  - { status: "duplicate", group } an identical group is already saved
 *  - { status: "saved", group }     a new group was saved
 *
 * "Identical" means the same name AND the same set of tab urls, so clicking
 * Save group again on an unchanged group won't pile up duplicate copies.
 */
async function saveCurrentGroup() {
  const [active] = await chrome.tabs.query({
    active: true,
    currentWindow: true,
  });
  if (!active || active.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) {
    return { status: "no-group" };
  }

  const group = await chrome.tabGroups.get(active.groupId);
  const name = group.title || "Untitled group";
  const tabs = (await chrome.tabs.query({ groupId: active.groupId })).filter(
    isSavable,
  );

  const key = tabsKey(tabs);
  const existing = await getGroups();
  const dup = existing.find((g) => g.name === name && tabsKey(g.tabs) === key);
  if (dup) return { status: "duplicate", group: dup };

  const saved = await addGroup({ name, color: group.color, tabs });
  return { status: "saved", group: saved };
}

// Local placeholder page a restored tab points at until the user opens it.
const LAZY_PAGE = chrome.runtime.getURL("src/lazy/lazy.html");

/** Build the lazy-placeholder URL that carries the real url + title. */
function lazyUrl(tab) {
  const q = new URLSearchParams({ u: tab.url ?? "", t: tab.title ?? "" });
  return `${LAZY_PAGE}?${q.toString()}`;
}

/**
 * The real { url, title } a tab represents. A restored-but-unvisited tab sits on
 * our lazy placeholder (a chrome-extension:// url) that carries the real target
 * in ?u= / ?t=; decode that so snapshotting a restored window recovers the real
 * urls instead of dropping every not-yet-loaded tab.
 */
function effectiveTab(tab) {
  // A freshly created tab may still carry its target in pendingUrl only.
  const u = tab.url || tab.pendingUrl || "";
  if (u.startsWith(LAZY_PAGE)) {
    try {
      const p = new URL(u).searchParams;
      return { url: p.get("u") || u, title: p.get("t") || tab.title || "" };
    } catch {
      return { url: u, title: tab.title ?? "" };
    }
  }
  return { url: u, title: tab.title ?? "" };
}

/** Snapshot a list of tabs into savable { url, title } records. */
function snapshotTabs(tabs) {
  return tabs.map(effectiveTab).filter((t) => /^https?:/.test(t.url));
}

/* ------------------------------------------------------------------ *
 * Active-workspace tracking
 *
 * Remembers which saved group is currently active (expanded) in each window.
 * Stored in chrome.storage.local (not session) so the mapping survives a
 * service-worker restart — the side panel reads it to show which workspace a
 * window is viewing, and live-sync writes that workspace's tabs back as the
 * user browses. The map lives under one key: { [windowId]: savedGroupId }.
 * ------------------------------------------------------------------ */

const ACTIVE_KEY = "tabinet.active";

async function getActiveMap() {
  const data = await chrome.storage.local.get(ACTIVE_KEY);
  return data[ACTIVE_KEY] ?? {};
}

async function getActiveGroup(windowId) {
  return (await getActiveMap())[windowId];
}

async function setActiveGroup(windowId, id) {
  await mutateWs(ACTIVE_KEY, (map) => {
    map[windowId] = id;
  });
}

async function clearActiveGroup(windowId) {
  await mutateWs(ACTIVE_KEY, (map) => {
    if (!(windowId in map)) return false;
    delete map[windowId];
  });
}

// Windows currently mid-switch: their tab churn must not trigger live-sync,
// new-tab adoption, or emptied-workspace handling (that would write a half-open
// set into the wrong group, or re-enter the switch).
const switching = new Set();

/**
 * Run `fn` with the window marked as mid-switch, so the tab churn it causes
 * can't trigger live-sync or new-tab adoption. Nests safely: if the window is
 * already guarded, only the outermost holder releases it.
 */
async function withSwitchGuard(windowId, fn) {
  const held = !switching.has(windowId);
  if (held) switching.add(windowId);
  try {
    return await fn();
  } finally {
    if (held) switching.delete(windowId);
  }
}

/* ------------------------------------------------------------------ *
 * Workspace ↔ native-tab-group bookkeeping
 *
 * Two storage.local maps, nested by window so multiple windows each keep their
 * own loaded workspaces:
 *   tabinet.wsgroups -> { [windowId]: { [savedGroupId]: nativeTabGroupId } }
 *   tabinet.wsorder  -> { [windowId]: [savedGroupId, ...] }   // MRU-first (LRU)
 * Native tab-group ids are real browser state, so they survive a service-worker
 * restart; we validate them with chrome.tabGroups.get before trusting them.
 * ------------------------------------------------------------------ */

const WS_MAP_KEY = "tabinet.wsgroups";
const WS_ORDER_KEY = "tabinet.wsorder";
const NONE = chrome.tabGroups.TAB_GROUP_ID_NONE;

// Per window, how many workspaces stay LOADED (grouped, in memory) at once.
// The active one + a few recent ones are kept live for zero-reload switching;
// beyond this the least-recently-used workspace's tabs are closed (it reopens
// lazily on return), so memory stays bounded no matter how many workspaces you
// accumulate. Raise to trade memory for more reload-free workspaces.
const MAX_LOADED_WORKSPACES = 3;

// Our color names line up 1:1 with chrome.tabGroups.Color; fall back defensively.
const VALID_GROUP_COLORS = new Set([
  "grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange",
]);
const colorFor = (c) => (VALID_GROUP_COLORS.has(c) ? c : "grey");

async function getAllWs(key) {
  const data = await chrome.storage.local.get(key);
  return data[key] ?? {};
}

// Every write to the bookkeeping maps is a read-modify-write of ONE object that
// holds all windows. Two of them interleaving (a switch, live sync's stale-id
// cleanup, a window closing, startup adoption) let the later write put back
// what the earlier one changed — a workspace's group mapping could vanish, and
// the next switch opened that workspace a second time. One queue for all of
// them makes each update atomic.
let bookkeeping = Promise.resolve();
function mutateWs(key, fn) {
  const run = bookkeeping.then(async () => {
    const all = await getAllWs(key);
    const next = fn(all);
    if (next !== false) await chrome.storage.local.set({ [key]: all });
  });
  bookkeeping = run.catch(() => {});
  return run;
}

async function getWsMap(windowId) {
  return (await getAllWs(WS_MAP_KEY))[windowId] ?? {};
}

async function setWsMap(windowId, map) {
  await mutateWs(WS_MAP_KEY, (all) => {
    if (Object.keys(map).length) all[windowId] = map;
    else delete all[windowId];
  });
}

async function getWsOrder(windowId) {
  return (await getAllWs(WS_ORDER_KEY))[windowId] ?? [];
}

async function setWsOrder(windowId, order) {
  await mutateWs(WS_ORDER_KEY, (all) => {
    if (order.length) all[windowId] = order;
    else delete all[windowId];
  });
}

// Mark a workspace most-recently-used in its window (front of the LRU list).
async function touchWorkspaceOrder(windowId, savedId) {
  const order = (await getWsOrder(windowId)).filter((s) => s !== savedId);
  order.unshift(savedId);
  await setWsOrder(windowId, order);
}

// Forget all bookkeeping for a closed window.
async function cleanupWindow(windowId) {
  cancelHydrate(`win:${windowId}`);
  cancelWarm(`win:${windowId}`);
  for (const key of [WS_MAP_KEY, WS_ORDER_KEY]) {
    await mutateWs(key, (all) => {
      if (!(windowId in all)) return false;
      delete all[windowId];
    });
  }
  await clearActiveGroup(windowId);
}

// The native tab-group id currently holding `savedId` in `windowId`, or null if
// it isn't loaded (or its group was torn down behind our back).
async function loadedGroupId(windowId, savedId) {
  const gid = (await getWsMap(windowId))[savedId];
  if (gid == null) return null;
  const g = await chrome.tabGroups.get(gid).catch(() => null);
  if (g && g.windowId === windowId) return gid;
  // Stale mapping — drop it (only if it still points at that dead group).
  await mutateWs(WS_MAP_KEY, (all) => {
    if (all[windowId]?.[savedId] !== gid) return false;
    delete all[windowId][savedId];
    if (!Object.keys(all[windowId]).length) delete all[windowId];
  });
  return null;
}

async function setLoadedGroupId(windowId, savedId, gid) {
  await mutateWs(WS_MAP_KEY, (all) => {
    const map = all[windowId] ?? {};
    if (gid == null) delete map[savedId];
    else map[savedId] = gid;
    if (Object.keys(map).length) all[windowId] = map;
    else delete all[windowId];
  });
}

/**
 * Open a saved workspace in `windowId`.
 *
 * Tabs open onto a tiny LOCAL placeholder page (see src/lazy/lazy.js) instead
 * of their real URL, so a big workspace appears instantly with zero network
 * load; each tab navigates to its real URL only when first viewed.
 *
 * With `grouped` (the default) the tabs are bundled into one native tab group
 * titled/colored like the workspace — that group is what lets the workspace
 * stay live in the background later. Without it they stay plain tabs, so the
 * workspace leaves no trace in the tab strip or the bookmarks bar; the cost is
 * that switching away has to close them (it reopens lazily on return).
 *
 * Returns { gid, tabIds } — gid is null when ungrouped, or if nothing opened.
 */
async function openWorkspaceGroup(group, windowId, { grouped = true } = {}) {
  const created = await Promise.all(
    group.tabs.map((tab) =>
      chrome.tabs
        .create({ url: lazyUrl(tab), active: false, windowId })
        .then((t) => t.id)
        .catch(() => null),
    ),
  );
  const tabIds = created.filter((id) => id != null);
  if (!tabIds.length || !grouped) return { gid: null, tabIds };

  let gid = null;
  try {
    gid = await chrome.tabs.group({ tabIds, createProperties: { windowId } });
    await chrome.tabGroups.update(gid, {
      title: group.name,
      color: colorFor(group.color),
      collapsed: false,
    });
  } catch (e) {
    console.error("Tabinet openWorkspaceGroup:", e);
  }
  if (gid != null) await setLoadedGroupId(windowId, group.id, gid);
  return { gid, tabIds };
}

/**
 * A workspace just came into view: get its not-yet-loaded tabs ready in the
 * background, so a click never pays for a cold page.
 *
 * Two phases, strongest first:
 *
 *  1. HYDRATE — actually load the placeholder tabs, a few at a time (see
 *     src/background/hydrate.js). Each tab ends up on its real, fully rendered
 *     page while the user is still reading the first one, so clicking it is
 *     just a switch of what's on screen. This is what removes cold loading.
 *  2. PRE-WARM — for anything past the hydration cap (a very large workspace),
 *     fall back to requesting the page from the worker (see prewarm.js): the
 *     tab stays on its placeholder, but cookies/DNS/TLS and the document are
 *     warm, so the eventual click is still far cheaper than a cold start.
 *
 * Hydration is what the "Pre-load tabs" setting turns off; with it off the
 * behaviour is exactly the old one — open placeholder tabs are pre-warmed only.
 *
 * NOTHING IS TOUCHED THAT ISN'T AN OPEN TAB IN THIS WINDOW. We only ever act on
 * tabs of the workspace that is on screen — found by its native group (`gid`)
 * or, for a workspace running ungrouped, by the ids we just opened (`tabIds`).
 * A workspace with no tabs open (not loaded, or evicted) is left completely
 * alone: no requests go out for saved urls that have no tab behind them. Of the
 * open tabs, only those still on the lazy placeholder need anything — one
 * already showing a real page is done, and `skipTabId` drops the tab we just
 * activated, which is loading itself.
 *
 * Fire-and-forget: a switch must never wait on the network. Keyed per window,
 * so switching again cancels this window's previous hydrate/warm runs.
 */
function warmWorkspace(windowId, { gid = null, tabIds = null, skipTabId = null } = {}) {
  (async () => {
    let tabs = [];
    if (gid != null) {
      tabs = await chrome.tabs.query({ windowId, groupId: gid }).catch(() => []);
    } else if (tabIds?.length) {
      tabs = await tabsByIds(tabIds);
    }
    // No open tabs (the group vanished, or the workspace isn't loaded) — then
    // there is nothing to prepare. We never reach out for a saved url that has
    // no tab behind it.
    if (!tabs.length) return;
    const key = `win:${windowId}`;

    const pending = tabs
      .filter((t) => t.windowId === windowId) // never stray outside this window
      .filter((t) => t.id !== skipTabId)
      .filter((t) => (t.url || t.pendingUrl || "").startsWith(LAZY_PAGE))
      .map((t) => ({ tabId: t.id, url: effectiveTab(t).url }))
      .filter((e) => /^https?:/i.test(e.url));
    if (!pending.length) return;

    if ((await getSettings()).preloadTabs === false) {
      await warmUrls(
        pending.map((e) => e.url),
        { key },
      );
      return;
    }

    // Everything the hydrator won't get to still gets the cheap network warm.
    const overflow = pending.slice(HYDRATE_LIMIT);
    if (overflow.length) {
      warmUrls(
        overflow.map((e) => e.url),
        { key },
      );
    }
    await hydrateTabs(pending, { key });
  })().catch((e) => console.warn("Tabinet warmWorkspace:", e));
}

/**
 * Ensure the outgoing active workspace's tabs are inside its native group, so
 * we can collapse them out of sight. `strayIds` are the window's ungrouped tabs
 * as they were before the switch started (plain new tabs, or the whole
 * workspace if it was running ungrouped); they get folded into the group too.
 * Returns the group id.
 */
async function ensureWorkspaceGrouped(windowId, group, strayIds = []) {
  let gid = await loadedGroupId(windowId, group.id);

  if (gid != null) {
    if (strayIds.length) {
      await chrome.tabs.group({ tabIds: strayIds, groupId: gid }).catch((e) =>
        console.error("Tabinet ensureWorkspaceGrouped add:", e),
      );
    }
    return gid;
  }
  if (!strayIds.length) return null; // nothing to group
  try {
    gid = await chrome.tabs.group({
      tabIds: strayIds,
      createProperties: { windowId },
    });
    await chrome.tabGroups.update(gid, {
      title: group.name,
      color: colorFor(group.color),
    });
  } catch (e) {
    console.error("Tabinet ensureWorkspaceGrouped create:", e);
    return null;
  }
  await setLoadedGroupId(windowId, group.id, gid);
  return gid;
}

/** Look up tabs by id, dropping any that closed in the meantime. */
async function tabsByIds(ids) {
  const tabs = await Promise.all(
    ids.map((id) => chrome.tabs.get(id).catch(() => null)),
  );
  return tabs.filter(Boolean);
}

/**
 * Close a workspace's tabs and dissolve its native group.
 *
 * The ungroup matters: emptying a group by closing its tabs is "close group" to
 * Chrome, which keeps the group saved and leaves a chip sitting in the
 * bookmarks bar forever. Ungrouping first deletes the group outright, so an
 * evicted or deleted workspace leaves nothing behind.
 */
async function closeWorkspaceTabs(windowId, savedId) {
  const gid = (await getWsMap(windowId))[savedId];
  await setLoadedGroupId(windowId, savedId, null);
  const order = (await getWsOrder(windowId)).filter((s) => s !== savedId);
  await setWsOrder(windowId, order);
  if (gid == null) return;
  const tabs = await chrome.tabs.query({ windowId, groupId: gid }).catch(() => []);
  const ids = tabs.map((t) => t.id).filter((id) => id != null);
  if (!ids.length) return;
  // Guarded: between the ungroup and the close these tabs sit ungrouped, and an
  // unguarded live-sync would read them as the active workspace's tabs.
  await withSwitchGuard(windowId, async () => {
    await chrome.tabs.ungroup(ids).catch(() => {});
    await chrome.tabs.remove(ids).catch(() => {});
  });
}

/**
 * Take the outgoing workspace out of the window entirely (the "doesn't stay
 * live" path): save what its tabs currently show — live sync is paused during a
 * switch, so this is the last chance to record them, and the auto-save switches
 * decide how much of it is written — then dissolve its group and close them. Nothing of it remains in the tab strip or the bookmarks bar;
 * it reopens lazily the next time you switch to it.
 *
 * `gid` is its native group (null if it was running ungrouped) and `strayIds`
 * the window's ungrouped tabs captured before the switch began.
 */
async function unloadWorkspace(windowId, group, gid, strayIds = []) {
  const savedId = group.id;
  const grouped =
    gid != null
      ? await chrome.tabs.query({ windowId, groupId: gid }).catch(() => [])
      : [];
  const strays = await tabsByIds(strayIds);
  const live = snapshotTabs([...grouped, ...strays]);
  // Same auto-save policy as live sync — closing a workspace is not a licence
  // to write back changes the user asked us not to save.
  const snap = live.length
    ? mergeTabs(group.tabs ?? [], live, resolveAutoSave(await getSettings()))
    : null;
  if (snap?.length && !sameTabs(group.tabs, snap)) {
    await updateGroup(savedId, { tabs: snap });
  }

  await setLoadedGroupId(windowId, savedId, null);
  await setWsOrder(
    windowId,
    (await getWsOrder(windowId)).filter((s) => s !== savedId),
  );

  const groupedIds = grouped.map((t) => t.id).filter((id) => id != null);
  if (groupedIds.length) await chrome.tabs.ungroup(groupedIds).catch(() => {});
  const ids = [...groupedIds, ...strays.map((t) => t.id).filter((id) => id != null)];
  if (ids.length) await chrome.tabs.remove(ids).catch(() => {});
}

// Enforce the per-window loaded-workspace cap by evicting the least-recently
// used ones. The active/target workspace sits at the front, so it's never hit.
async function evictWorkspaces(windowId) {
  const order = await getWsOrder(windowId);
  if (order.length <= MAX_LOADED_WORKSPACES) return;
  const evicted = order.slice(MAX_LOADED_WORKSPACES);
  for (const savedId of evicted) await closeWorkspaceTabs(windowId, savedId);
}

/* ------------------------------------------------------------------ *
 * Re-attaching workspaces after a browser restart
 *
 * Window ids and tab-group ids are only valid for one browser session. Chrome
 * restores the window — including every live workspace's native tab group —
 * but with NEW ids, so the bookkeeping above no longer points at them. Left
 * alone, each restored group became an orphan: the next switch opened the
 * workspace again as a second group, the old one stayed in the tab strip and
 * the bookmarks bar, and every restart added another copy.
 *
 * So the bookkeeping is reset when the browser starts (old ids could even
 * collide with new ones and make us collapse or close the wrong group), and
 * each window's restored groups are matched back to their saved workspaces by
 * title. A second copy of a workspace that is already attached is folded into
 * the first: tabs it has that the first lacks move over, exact duplicates
 * close. Groups whose title matches no saved workspace are the user's own and
 * are never touched.
 * ------------------------------------------------------------------ */

/** Forget every window's workspace bookkeeping (ids from a past session). */
async function resetSessionState() {
  await chrome.storage.local.remove([WS_MAP_KEY, WS_ORDER_KEY, ACTIVE_KEY]);
}

/** A native group's tabs and their effective urls. */
async function groupTabUrls(windowId, gid) {
  const tabs = await chrome.tabs.query({ windowId, groupId: gid }).catch(() => []);
  return { tabs, urls: tabs.map((tab) => effectiveTab(tab).url) };
}

/** How many of `urls` the saved group holds. */
function overlap(group, urls) {
  const have = new Set(group.tabs.map((tab) => tab.url));
  return urls.reduce((n, u) => n + (have.has(u) ? 1 : 0), 0);
}

/**
 * Fold the duplicate native group `dupGid` into `keepGid`: tabs whose url the
 * kept group lacks move over, the rest close. The duplicate group is dissolved
 * (ungrouped first, so Chrome doesn't keep it as a saved bookmarks-bar chip).
 */
async function foldDuplicateGroup(windowId, dupGid, keepGid) {
  const { urls: keepUrls } = await groupTabUrls(windowId, keepGid);
  const have = new Set(keepUrls);
  const { tabs } = await groupTabUrls(windowId, dupGid);
  const move = [];
  const close = [];
  for (const tab of tabs) {
    const u = effectiveTab(tab).url;
    if (/^https?:/.test(u) && !have.has(u)) {
      have.add(u);
      move.push(tab.id);
    } else {
      close.push(tab.id);
    }
  }
  await withSwitchGuard(windowId, async () => {
    if (move.length) {
      await chrome.tabs.group({ tabIds: move, groupId: keepGid }).catch(() => {});
    }
    if (close.length) {
      await chrome.tabs.ungroup(close).catch(() => {});
      await chrome.tabs.remove(close).catch(() => {});
    }
  });
}

/**
 * Match a window's native tab groups back to saved workspaces (see above), and
 * work out which workspace the window is showing if that was lost too.
 * Safe to run any time: already-attached groups are left as they are.
 */
async function adoptWindowGroups(windowId) {
  const groups = await getGroups();
  if (!groups.length) return;
  const native = await chrome.tabGroups.query({ windowId }).catch(() => []);
  const nativeIds = new Set(native.map((g) => g.id));

  const map = await getWsMap(windowId);
  for (const [sid, gid] of Object.entries(map)) {
    if (!nativeIds.has(gid)) delete map[sid]; // that group is gone
  }
  const order = (await getWsOrder(windowId)).filter((sid) => sid in map);
  const attached = new Set(Object.values(map));

  for (const ng of native) {
    if (attached.has(ng.id)) continue;
    const named = groups.filter((g) => g.name === (ng.title ?? ""));
    if (!named.length) continue; // not one of ours
    const { urls } = await groupTabUrls(windowId, ng.id);
    const byOverlap = (a, b) => overlap(b, urls) - overlap(a, urls);
    const free = named.filter((g) => map[g.id] == null).sort(byOverlap)[0];
    if (free) {
      map[free.id] = ng.id;
      attached.add(ng.id);
      if (ng.collapsed) order.push(free.id); // background workspace: LRU end
      else order.unshift(free.id);
      continue;
    }
    // Every same-named workspace is already attached: this is a stale copy.
    const keep = named.filter((g) => map[g.id] != null).sort(byOverlap)[0];
    await foldDuplicateGroup(windowId, ng.id, map[keep.id]);
  }
  await setWsMap(windowId, map);
  await setWsOrder(windowId, order);

  // Which workspace is on screen? Keep a still-valid answer; otherwise take the
  // group holding the active tab, or — for a workspace that runs ungrouped —
  // a saved group whose urls the window's ungrouped tabs match exactly. (Only
  // exactly: live sync would otherwise overwrite that group with this window.)
  const activeId = await getActiveGroup(windowId);
  if (activeId && groups.some((g) => g.id === activeId)) return;
  const [activeTab] = await chrome.tabs
    .query({ windowId, active: true })
    .catch(() => []);
  if (activeTab && activeTab.groupId != null && activeTab.groupId !== NONE) {
    const sid = Object.keys(map).find((k) => map[k] === activeTab.groupId);
    if (sid) await setActiveGroup(windowId, sid);
    return;
  }
  const loose = snapshotTabs(
    await chrome.tabs.query({ windowId, groupId: NONE }).catch(() => []),
  );
  if (!loose.length) return;
  const key = tabsKey(loose);
  const match = groups.find((g) => map[g.id] == null && tabsKey(g.tabs) === key);
  if (match) await setActiveGroup(windowId, match.id);
}

async function adoptAllWindows() {
  const wins = await chrome.windows
    .getAll({ windowTypes: ["normal"] })
    .catch(() => []);
  for (const w of wins) {
    await adoptWindowGroups(w.id).catch((e) => console.warn("Tabinet adopt:", e));
  }
}

/**
 * Open every tab of a saved group (ungrouped, additive) in one window — the
 * given one, else the current one. Everything stays inside that single window;
 * Tabinet never opens another browser window.
 *
 * The tabs land on the placeholder so they all appear at once, then get loaded
 * in the background right away — same as a workspace switch, so clicking one
 * afterwards doesn't wait for a cold page.
 */
async function restoreGroup(id, windowId = null) {
  const groups = await getGroups();
  const group = groups.find((g) => g.id === id);
  if (!group || group.tabs.length === 0) return;
  if (windowId == null) {
    const w = await chrome.windows.getCurrent().catch(() => null);
    windowId = w?.id ?? null;
  }
  if (windowId == null) return; // no window to open into
  // Opening the same group twice used to stack a second copy of every tab
  // (and live sync then saved the copies into the active workspace). Skip urls
  // this window already shows.
  const open = new Set(
    snapshotTabs(await visibleTabs(windowId)).map((tab) => tab.url),
  );
  const missing = group.tabs.filter((tab) => {
    if (open.has(tab.url)) return false;
    open.add(tab.url);
    return true;
  });
  if (!missing.length) return;
  const created = await Promise.all(
    missing.map((tab) =>
      chrome.tabs
        .create({ url: lazyUrl(tab), active: false, windowId })
        .catch(() => null),
    ),
  );
  const opened = created.filter(Boolean);
  if (!opened.length) return;
  warmWorkspace(windowId, { tabIds: opened.map((t) => t.id) });
}

// The backup group keeps at most this many tabs (newest last), so it stays
// well inside chrome.storage.sync's per-item quota.
const BACKUP_MAX_TABS = 100;

/**
 * Persist unsaved ungrouped tabs before we clear them, so a switch from a
 * window with no tracked workspace never loses them.
 *
 * This used to add a fresh "Backup — <date>" group on EVERY such switch (each
 * new window, every browser restart), so saved groups piled up endlessly. Now:
 *  - tabs whose url is already in some saved group are skipped — closing them
 *    loses nothing;
 *  - whatever is left goes into ONE shared backup group (flagged `backup`),
 *    appended and de-duplicated, capped at BACKUP_MAX_TABS.
 */
async function persistUnsavedTabs(current, groups) {
  if (!current.length) return;
  const saved = new Set(groups.flatMap((g) => g.tabs.map((tab) => tab.url)));
  const fresh = [];
  for (const tab of current) {
    if (saved.has(tab.url)) continue;
    saved.add(tab.url); // also drops repeats within `current`
    fresh.push(tab);
  }
  if (!fresh.length) return; // everything is already saved somewhere

  const backup = groups.find((g) => g.backup === true);
  if (backup) {
    const tabs = [...backup.tabs, ...fresh].slice(-BACKUP_MAX_TABS);
    await updateGroup(backup.id, { tabs });
    return;
  }
  await initI18n();
  await addGroup({
    name: t("backupGroupName"),
    color: "grey",
    tabs: fresh.slice(-BACKUP_MAX_TABS),
    backup: true,
  });
}

/**
 * Switch a window to a saved workspace (Safari-style):
 *  0. capture what belongs to the OUTGOING workspace before anything new opens,
 *  1. bring the target workspace into view — reuse its already-loaded native
 *     group (expand it → zero reload) when present, else open it fresh,
 *  2. get the outgoing workspace out of sight: collapse its native group if it
 *     stays live (its tabs keep running), otherwise save and close it,
 *  3. bound memory by evicting least-recently-used loaded workspaces,
 *  4. remember the target as this window's active workspace.
 */
async function switchToGroup(id, windowId) {
  const groups = await getGroups();
  const group = groups.find((g) => g.id === id);
  if (!group || group.tabs.length === 0) return;

  if (windowId == null) {
    const w = await chrome.windows.getCurrent().catch(() => null);
    windowId = w?.id;
  }
  if (windowId == null) return restoreGroup(id); // no window: plain additive open

  // Re-attach restored/orphaned groups first, so the target is reused instead
  // of opened a second time and the outgoing workspace is recognised.
  await adoptWindowGroups(windowId).catch((e) => console.warn("Tabinet adopt:", e));

  const prevId = await getActiveGroup(windowId);
  if (prevId === id) {
    // Already active — just make sure it's expanded and focused.
    const gid = await loadedGroupId(windowId, id);
    if (gid != null) {
      await chrome.tabGroups.update(gid, { collapsed: false }).catch(() => {});
    }
    warmWorkspace(windowId, { gid }); // top up any still-cold tabs
    return;
  }

  switching.add(windowId);
  try {
    const settings = await getSettings();
    const prevGroup = prevId ? groups.find((g) => g.id === prevId) : null;

    // 0) Everything ungrouped right now belongs to the outgoing workspace —
    //    a plain new tab, or its whole tab set if it was running ungrouped.
    //    Capture it BEFORE opening the target, whose tabs may be ungrouped too
    //    and would otherwise be indistinguishable from it.
    const prevGid = prevGroup ? await loadedGroupId(windowId, prevId) : null;
    const strayTabs = await chrome.tabs.query({ windowId, groupId: NONE });
    const strayIds = strayTabs.map((t) => t.id).filter((tid) => tid != null);

    // 1) Bring the target into view: reuse its loaded group (no reload) or open.
    let gid = await loadedGroupId(windowId, id);
    let openedIds = null;
    let firstTabId = null;
    if (gid != null) {
      await chrome.tabGroups.update(gid, { collapsed: false }).catch(() => {});
      const tabs = await chrome.tabs.query({ windowId, groupId: gid });
      firstTabId = tabs[0]?.id ?? null;
    } else {
      const opened = await openWorkspaceGroup(group, windowId, {
        grouped: resolveKeepLoaded(group, settings),
      });
      gid = opened.gid;
      openedIds = opened.tabIds;
      firstTabId = opened.tabIds[0] ?? null;
    }
    if (firstTabId != null) {
      await chrome.tabs.update(firstTabId, { active: true }).catch(() => {});
    }
    // Warm the rest in the background while the user looks at the first tab.
    warmWorkspace(windowId, { gid, tabIds: openedIds, skipTabId: firstTabId });

    // 2) Get the outgoing workspace out of sight. A tracked workspace either
    //    stays live (grouped + collapsed, so switching back is instant) or is
    //    saved and closed, leaving no tab group behind. Untracked ungrouped
    //    tabs are unsaved scratch — back them up and clear them.
    if (prevGroup) {
      if (resolveKeepLoaded(prevGroup, settings)) {
        const pgid = await ensureWorkspaceGrouped(windowId, prevGroup, strayIds);
        if (pgid != null) {
          await chrome.tabGroups.update(pgid, { collapsed: true }).catch(() => {});
          await touchWorkspaceOrder(windowId, prevId);
        }
      } else {
        await unloadWorkspace(windowId, prevGroup, prevGid, strayIds);
      }
    } else {
      await persistUnsavedTabs(snapshotTabs(strayTabs), groups);
      if (strayIds.length) await chrome.tabs.remove(strayIds).catch(() => {});
    }

    // 3) Mark target most-recent, then enforce the memory cap.
    await touchWorkspaceOrder(windowId, id);
    await evictWorkspaces(windowId);

    // 4) Record the active workspace and keep focus on this window.
    await setActiveGroup(windowId, id);
    await chrome.windows.update(windowId, { focused: true }).catch(() => {});
  } finally {
    switching.delete(windowId);
  }
}

/* ------------------------------------------------------------------ *
 * Live workspace sync
 *
 * While a window has an active workspace, mirror the tabs in that workspace's
 * native group back into the saved group as the user browses — so the stored
 * snapshot always reflects the real, up-to-date pages (including where a login
 * flow finally lands). Only the ACTIVE group's tabs are synced; collapsed
 * (background) workspaces keep the snapshot they were frozen with.
 *
 * How much is mirrored is up to two independent settings (storage.js
 * mergeTabs): whether a tab that NAVIGATES updates its saved slot, and whether
 * tabs you OPEN or CLOSE change the saved workspace's size. With both off the
 * saved copy is frozen until you save over it yourself.
 * ------------------------------------------------------------------ */

const syncTimers = new Map(); // windowId -> timeout id

function scheduleWorkspaceSync(windowId) {
  if (windowId == null || switching.has(windowId)) return;
  clearTimeout(syncTimers.get(windowId));
  // Coalesce the burst of events a single navigation/close emits.
  syncTimers.set(
    windowId,
    setTimeout(() => {
      syncTimers.delete(windowId);
      syncWorkspace(windowId).catch((e) =>
        console.error("Tabinet syncWorkspace:", e),
      );
    }, 500),
  );
}

async function syncWorkspace(windowId) {
  if (switching.has(windowId)) return;
  const activeId = await getActiveGroup(windowId);
  if (!activeId) return;

  const groups = await getGroups();
  if (!groups.some((g) => g.id === activeId)) {
    await clearActiveGroup(windowId); // deleted elsewhere — stop tracking
    return;
  }

  // The active workspace's tabs are those in its native group, or — before it
  // has been grouped — the window's ungrouped tabs.
  const gid = await loadedGroupId(windowId, activeId);
  const query = gid != null ? { windowId, groupId: gid } : { windowId, groupId: NONE };
  const live = snapshotTabs(await chrome.tabs.query(query));
  // Never overwrite a saved group with an empty set — an emptied workspace is
  // handled as a switch (see handleEmptiedWorkspace), not a wipe.
  if (!live.length) return;

  const saved = groups.find((g) => g.id === activeId);
  const tabs = mergeTabs(saved?.tabs ?? [], live, resolveAutoSave(await getSettings()));
  if (!tabs?.length || sameTabs(saved?.tabs, tabs)) return; // nothing to write
  await updateGroup(activeId, { tabs });
}

/**
 * The active workspace's tabs were all closed. Switch the window to another
 * loaded workspace (expand its collapsed group — no reload) if one exists, else
 * open the next saved group, else leave a blank tab so the window survives. The
 * just-emptied group keeps its last saved snapshot.
 */
async function handleEmptiedWorkspace(windowId, activeId) {
  if (switching.has(windowId)) return;
  switching.add(windowId);
  try {
    // Several onRemoved handlers can get here for one close; only act if the
    // workspace is still the active one and still empty.
    if ((await getActiveGroup(windowId)) !== activeId) return;
    if ((await activeWorkspaceTabCount(windowId, activeId)) > 0) return;
    // The emptied workspace's tabs are gone; forget its (now-empty) group.
    await closeWorkspaceTabs(windowId, activeId);

    // Prefer another workspace already loaded in this window (zero reload).
    const order = await getWsOrder(windowId);
    let nextId = null;
    for (const sid of order) {
      if (sid === activeId) continue;
      if ((await loadedGroupId(windowId, sid)) != null) {
        nextId = sid;
        break;
      }
    }
    if (nextId != null) {
      const gid = await loadedGroupId(windowId, nextId);
      await chrome.tabGroups.update(gid, { collapsed: false }).catch(() => {});
      const tabs = await chrome.tabs.query({ windowId, groupId: gid });
      if (tabs[0]?.id != null) {
        await chrome.tabs.update(tabs[0].id, { active: true }).catch(() => {});
      }
      warmWorkspace(windowId, { gid, skipTabId: tabs[0]?.id ?? null });
      await touchWorkspaceOrder(windowId, nextId);
      await setActiveGroup(windowId, nextId);
      return;
    }

    // Nothing else is loaded here. Don't open a saved workspace the user
    // didn't ask for — that reopened the first saved group (usually the
    // backup) every time a workspace was closed. Just stop tracking.
    await clearActiveGroup(windowId);
  } catch (e) {
    console.warn("Tabinet handleEmptiedWorkspace:", e);
    await clearActiveGroup(windowId).catch(() => {});
  } finally {
    switching.delete(windowId);
  }
}

// Count the tabs currently belonging to a window's active workspace.
async function activeWorkspaceTabCount(windowId, activeId) {
  const gid = await loadedGroupId(windowId, activeId);
  const query = gid != null ? { windowId, groupId: gid } : { windowId, groupId: NONE };
  const tabs = await chrome.tabs.query(query).catch(() => []);
  return tabs.length;
}

/**
 * A plain new tab (Ctrl+T, sidebar "new tab", a link opened in a new tab) lands
 * ungrouped. Fold it into the active workspace's group so it belongs to that
 * workspace — otherwise it would stay visible after we collapse the group on the
 * next switch, leaking into the next workspace's view.
 */
async function adoptTabIntoActiveGroup(tab) {
  if (tab.groupId != null && tab.groupId !== NONE) return; // already grouped
  const windowId = tab.windowId;
  const activeId = await getActiveGroup(windowId);
  if (!activeId) return;
  const gid = await loadedGroupId(windowId, activeId);
  if (gid == null) return; // active workspace isn't grouped yet; it IS the visible set
  await chrome.tabs.group({ tabIds: [tab.id], groupId: gid }).catch(() => {});
}

/**
 * Close a deleted workspace's loaded tabs across every window, and forget it.
 * The side panel / editor delete groups straight through the storage layer, so
 * a storage.onChanged listener drives this on any deletion.
 */
async function reconcileWorkspaces() {
  const alive = new Set((await getGroups()).map((g) => g.id));
  // A window whose active workspace was deleted stops tracking it first, so
  // closing its tabs below isn't read as "the workspace was emptied".
  for (const [windowId, activeId] of Object.entries(await getActiveMap())) {
    if (!alive.has(activeId)) await clearActiveGroup(Number(windowId));
  }
  const mapAll = await getAllWs(WS_MAP_KEY);
  for (const [windowId, map] of Object.entries(mapAll)) {
    for (const savedId of Object.keys(map)) {
      if (!alive.has(savedId)) await closeWorkspaceTabs(Number(windowId), savedId);
    }
  }
}

/**
 * A saved workspace was renamed or recoloured (side panel / editor write
 * straight to storage). Carry that over to its live native groups.
 *
 * Restored groups are matched back to their workspace by TITLE after a browser
 * restart. A live group still wearing the old name matched nothing, so it was
 * left behind as an orphan and the next switch opened the workspace again —
 * one extra copy of its tabs per rename.
 */
async function retitleWorkspace(savedId, group) {
  const mapAll = await getAllWs(WS_MAP_KEY);
  for (const map of Object.values(mapAll)) {
    const gid = map[savedId];
    if (gid == null) continue;
    await chrome.tabGroups
      .update(gid, { title: group.name, color: colorFor(group.color) })
      .catch(() => {});
  }
}

/* ------------------------------------------------------------------ *
 * Event wiring
 * ------------------------------------------------------------------ */

// A new browser session: drop last session's ids and re-attach the restored
// workspaces. Session restore can finish after onStartup fires, so look again
// a little later (adoption is idempotent).
chrome.runtime.onStartup?.addListener(() => {
  resetSessionState()
    .then(adoptAllWindows)
    .catch((e) => console.warn("Tabinet startup:", e));
  setTimeout(() => adoptAllWindows().catch(() => {}), 5000);
});

chrome.tabs.onCreated.addListener((tab) => {
  const wid = tab.windowId;
  if (wid == null || switching.has(wid)) return; // our own switch churn
  adoptTabIntoActiveGroup(tab).catch((e) =>
    console.error("Tabinet adoptTab:", e),
  );
  scheduleWorkspaceSync(wid);
});

chrome.tabs.onRemoved.addListener((_tabId, info) => {
  const wid = info.windowId;
  if (info.isWindowClosing) return; // whole window going away; leave it be
  if (switching.has(wid)) return; // our own switch / eviction churn
  (async () => {
    const activeId = await getActiveGroup(wid);
    if (!activeId) return;
    if ((await activeWorkspaceTabCount(wid, activeId)) <= 0) {
      await handleEmptiedWorkspace(wid, activeId);
    } else {
      scheduleWorkspaceSync(wid);
    }
  })().catch((e) => console.error("Tabinet onRemoved:", e));
});

chrome.tabs.onMoved.addListener((_tabId, info) =>
  scheduleWorkspaceSync(info.windowId),
);

chrome.tabs.onAttached.addListener((_tabId, info) =>
  scheduleWorkspaceSync(info.newWindowId),
);

chrome.tabs.onDetached.addListener((_tabId, info) =>
  scheduleWorkspaceSync(info.oldWindowId),
);

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  // A finished navigation (or a lazy placeholder resolving to its real URL) is
  // the interesting signal — that's when the stored URL should update.
  if (changeInfo.url || changeInfo.status === "complete") {
    scheduleWorkspaceSync(tab.windowId);
  }
});

chrome.windows.onRemoved.addListener((windowId) => {
  clearTimeout(syncTimers.get(windowId));
  syncTimers.delete(windowId);
  cleanupWindow(windowId).catch((e) => console.error("Tabinet onRemoved(win):", e));
});

// A deletion in the side panel / editor writes straight to storage; prune any
// loaded tabs for groups that no longer exist. "tabinet.order" is the storage
// layer's group index key, which changes on add/remove.
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" && areaName !== "sync") return;
  if ("tabinet.order" in changes) {
    reconcileWorkspaces().catch((e) =>
      console.error("Tabinet reconcileWorkspaces:", e),
    );
  }
  for (const [key, { oldValue, newValue }] of Object.entries(changes)) {
    if (!key.startsWith("tabinet.g.") || !oldValue || !newValue) continue;
    if (oldValue.name === newValue.name && oldValue.color === newValue.color) continue;
    retitleWorkspace(newValue.id, newValue).catch((e) =>
      console.error("Tabinet retitleWorkspace:", e),
    );
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case "SAVE_CURRENT_WINDOW": {
        const res = await saveCurrentWindow(msg.payload);
        sendResponse({ ok: res.status !== "empty", ...res });
        break;
      }
      case "SAVE_CURRENT_GROUP": {
        const res = await saveCurrentGroup();
        sendResponse({ ok: res.status !== "no-group", ...res });
        break;
      }
      case "RESTORE_GROUP":
        // "Open all" switches workspace (collapse current + show target); other
        // callers (editor) keep the additive restore.
        if (msg.switch) await switchToGroup(msg.id, msg.windowId);
        else await restoreGroup(msg.id, msg.windowId ?? null);
        sendResponse({ ok: true });
        break;
      case "REMOVE_GROUP":
        await removeGroup(msg.id); // reconcileWorkspaces (storage.onChanged) cleans tabs
        sendResponse({ ok: true });
        break;
      case "RENAME_GROUP":
        await renameGroup(msg.id, msg.name);
        sendResponse({ ok: true });
        break;
      case "IMPORT_GROUPS": {
        const count = await importGroups(msg.groups, { mode: msg.mode });
        sendResponse({ ok: true, count });
        break;
      }
      case "LIST_GROUPS":
        sendResponse({ ok: true, groups: await getGroups() });
        break;
      case "GET_ACTIVE_GROUP":
        sendResponse({ ok: true, activeId: await getActiveGroup(msg.windowId) });
        break;
      default:
        sendResponse({ ok: false, error: "unknown message type" });
    }
  })();
  // Keep the message channel open for the async response.
  return true;
});

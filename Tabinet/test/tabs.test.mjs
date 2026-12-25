/**
 * Regression tests: Tabinet must not open tabs nobody asked for, or keep
 * stacking copies of the same tabs.
 *
 *  - closing every tab of the workspace on screen opens nothing new (it used to
 *    open the first saved group — usually the big shared backup — so tabs the
 *    user closed kept coming back, and grew each round);
 *  - deleting the workspace on screen opens nothing new either;
 *  - a renamed workspace's live tab group is renamed too, so after a restart it
 *    is re-attached instead of left behind while a second copy opens;
 *  - opening a saved group from the editor twice doesn't stack duplicates;
 *  - two windows switching at once both keep their bookkeeping.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { install, sleep } from "./fake-chrome.mjs";

let pass = 0;
const ok = (name) => {
  pass += 1;
  console.log("  ok -", name);
};

let v = 0;
async function bootWorker(env, { groups, settings = {} }) {
  env.storage.local["tabinet.settings"] = {
    area: "local",
    keepLoaded: true,
    preloadTabs: false,
    language: "en",
    ...settings,
  };
  env.storage.local["tabinet.order"] = groups.map((g) => g.id);
  for (const g of groups) env.storage.local[`tabinet.g.${g.id}`] = structuredClone(g);
  const dir = `./.tmp/gen/t${++v}`;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.cpSync("./.tmp/src", `${dir}/src`, { recursive: true });
  fs.writeFileSync(`${dir}/package.json`, '{ "type": "module" }');
  await import(`${dir}/src/background/service-worker.js`);
  await sleep(5);
}

function send(env, msg) {
  return new Promise((resolve) => {
    env.chrome.runtime.onMessage.fire(msg, { id: "test" }, resolve);
  });
}

const group = (id, name, urls, extra = {}) => ({
  id,
  name,
  color: "blue",
  createdAt: 0,
  tabs: urls.map((u) => ({ url: u, title: u })),
  ...extra,
});

// The shared backup sits first in the list, as addGroup puts it there.
const BACKUP = group(
  "bk",
  "Backup (unsaved tabs)",
  Array.from({ length: 8 }, (_, i) => `https://old${i}.test/`),
  { backup: true },
);
const A = group("a", "Work", ["https://a1.test/", "https://a2.test/", "https://a3.test/"]);
const B = group("b", "Home", ["https://b1.test/", "https://b2.test/"]);

const active = (env, w = 1) => env.storage.local["tabinet.active"]?.[w];
const loadedGid = (env, sid, w = 1) => env.storage.local["tabinet.wsgroups"]?.[w]?.[sid];
const tabsIn = (env, gid) => [...env.tabs.values()].filter((t) => t.groupId === gid);

/* 1 — closing the workspace on screen opens nothing (both stay-live modes) */
for (const keepLoaded of [true, false]) {
  const env = install();
  await bootWorker(env, { groups: [BACKUP, A, B], settings: { keepLoaded } });
  env.addTab({ url: "https://b1.test/", active: true }); // already saved: no backup write
  await send(env, { type: "RESTORE_GROUP", id: "a", switch: true, windowId: 1 });
  await sleep(20);
  assert.equal(active(env), "a");
  const created = env.log.created.length;

  // The user closes Work's tabs one by one, like Ctrl+W.
  const work = keepLoaded ? tabsIn(env, loadedGid(env, "a")) : [...env.tabs.values()];
  for (const t of work) {
    await env.chrome.tabs.remove(t.id);
    await sleep(10);
  }
  await sleep(50);
  assert.equal(env.log.created.length, created, "no tab was opened");
  assert.equal(env.tabs.size, 0, "nothing came back");
  assert.equal(active(env), undefined, "the window no longer tracks Work");
  ok(`closing the workspace on screen opens nothing (stay live ${keepLoaded ? "on" : "off"})`);
}

/* 2 — …and with another workspace still loaded, that one comes back into view */
{
  const env = install();
  await bootWorker(env, { groups: [BACKUP, A, B] });
  env.addTab({ url: "https://b1.test/", active: true });
  await send(env, { type: "RESTORE_GROUP", id: "b", switch: true, windowId: 1 });
  await send(env, { type: "RESTORE_GROUP", id: "a", switch: true, windowId: 1 });
  await sleep(20);
  const created = env.log.created.length;
  const homeGid = loadedGid(env, "b");
  await env.chrome.tabs.remove(tabsIn(env, loadedGid(env, "a")).map((t) => t.id));
  await sleep(50);
  assert.equal(env.log.created.length, created, "no tab was opened");
  assert.equal(active(env), "b", "Home is on screen again");
  assert.equal(env.groups.get(homeGid).collapsed, false, "Home expanded");
  ok("closing it with another workspace loaded just brings that one back");
}

/* 3 — deleting the workspace on screen opens nothing */
{
  const env = install();
  await bootWorker(env, { groups: [BACKUP, A, B] });
  env.addTab({ url: "https://b1.test/", active: true });
  await send(env, { type: "RESTORE_GROUP", id: "a", switch: true, windowId: 1 });
  await sleep(20);
  const created = env.log.created.length;
  await send(env, { type: "REMOVE_GROUP", id: "a" });
  await sleep(80);
  assert.equal(env.log.created.length, created, "no tab was opened");
  assert.equal(active(env), undefined, "the deleted workspace isn't tracked");
  ok("deleting the workspace on screen opens nothing");
}

/* 4 — rename follows the live group, so a restart re-attaches it */
{
  const env = install();
  await bootWorker(env, { groups: [A, B] });
  env.addTab({ url: "https://b1.test/", active: true });
  await send(env, { type: "RESTORE_GROUP", id: "a", switch: true, windowId: 1 });
  await send(env, { type: "RESTORE_GROUP", id: "b", switch: true, windowId: 1 });
  await sleep(20);
  const workGid = loadedGid(env, "a");

  // The side panel / editor rename straight through storage.
  const saved = env.storage.local["tabinet.g.a"];
  await env.chrome.storage.local.set({
    "tabinet.g.a": { ...saved, name: "Work 2", color: "red" },
  });
  await sleep(20);
  assert.equal(env.groups.get(workGid).title, "Work 2", "live group renamed");
  assert.equal(env.groups.get(workGid).color, "red", "and recoloured");

  // A restart forgets every id; the group must be found again by its title.
  env.chrome.runtime.onStartup.fire();
  await sleep(30);
  const created = env.log.created.length;
  await send(env, { type: "RESTORE_GROUP", id: "a", switch: true, windowId: 1 });
  await sleep(20);
  assert.equal(env.log.created.length, created, "Work 2 was reused, not reopened");
  assert.equal(
    [...env.groups.values()].filter((g) => g.title.startsWith("Work")).length,
    1,
    "one Work group, no orphan",
  );
  ok("rename: the live group follows, so a restart re-attaches it");
}

/* 5 — opening a group from the editor twice doesn't stack duplicates */
{
  const env = install();
  await bootWorker(env, { groups: [A, B] });
  env.addTab({ url: "https://a1.test/", active: true }); // one of them is open already
  await send(env, { type: "RESTORE_GROUP", id: "a", windowId: 1 });
  await sleep(20);
  await send(env, { type: "RESTORE_GROUP", id: "a", windowId: 1 });
  await sleep(20);
  const urls = [...env.tabs.values()].map((t) => t.url);
  assert.equal(urls.length, 3, "a1 (already open) + a2 + a3, once each");
  ok("editor Open: tabs already in the window aren't opened again");
}

/* 6 — two windows switching at once keep both their bookkeeping */
{
  const env = install();
  await bootWorker(env, { groups: [A, B] });
  env.addTab({ windowId: 1, url: "https://b1.test/", active: true });
  env.addTab({ windowId: 2, url: "https://a1.test/", active: true });
  await Promise.all([
    send(env, { type: "RESTORE_GROUP", id: "a", switch: true, windowId: 1 }),
    send(env, { type: "RESTORE_GROUP", id: "b", switch: true, windowId: 2 }),
  ]);
  await sleep(30);
  assert.ok(loadedGid(env, "a", 1) != null, "window 1 still knows Work's group");
  assert.ok(loadedGid(env, "b", 2) != null, "window 2 still knows Home's group");
  assert.equal(active(env, 1), "a");
  assert.equal(active(env, 2), "b");
  ok("two windows switching at once both keep their bookkeeping");
}

console.log(`\nno unasked tabs: ${pass} checks passed`);

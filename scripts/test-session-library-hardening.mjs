import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  areLibrarySelectionsEqual,
  pruneLibrarySelection,
  summarizeLibrarySelection,
} from "../src/core/session-library-selection.ts";
import {
  buildFolderStructure,
  buildVisibleLibraryRows,
  getLibrarySnapshotIndex,
  isFolderOrDescendantOf,
} from "../src/core/session-library-projection.ts";
import {
  projectSessionRuntime,
  queryLibraryRows,
  resolveRuntimeStatus,
  searchLibrarySessions,
  searchSessionSummaries,
} from "../src/core/session-library-query.ts";

/* Deterministic LCG: no Math.random, identical fixture on every run. */
let seed = 0x51a7c0de;
const random = () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return seed / 0x100000000;
};
const pick = (items) => items[Math.floor(random() * items.length) % items.length];

const now = 1_750_000_000_000;
const folders = [];
const rootFolderIds = [];
const leafFolderIds = [];
for (let root = 0; root < 10; root += 1) {
  const rootId = `folder-root-${root + 1}`;
  folders.push({
    id: rootId,
    name: `Group ${root + 1}`,
    parentId: null,
    createdAt: now - 9000,
    updatedAt: now - root * 100,
  });
  rootFolderIds.push(rootId);
  for (let child = 0; child < 6; child += 1) {
    const childId = `${rootId}-child-${child + 1}`;
    folders.push({
      id: childId,
      name: `Item ${child + 1}`,
      parentId: rootId,
      createdAt: now - 8000,
      updatedAt: now - (root * 10 + child) * 10,
    });
    leafFolderIds.push(childId);
  }
}

const tagNames = [
  "prod", "lab", "serial", "field", "item2", "item10", "critical",
  "spare", "bench", "release", "alpha", "zeta",
];
const tags = tagNames.map((name, index) => ({
  id: `tag-${index + 1}`,
  name,
  createdAt: now - 7000 + index,
}));
const protocols = ["ssh", "serial", "tcp", "udp", "trdp", "modbus"];
const sessions = [];
for (let index = 1; index <= 10_000; index += 1) {
  const tagCount = Math.floor(random() * 4); // 0..3 tags
  const tagIds = [];
  for (let slot = 0; slot < tagCount; slot += 1) {
    const tagId = pick(tags).id;
    if (!tagIds.includes(tagId)) tagIds.push(tagId);
  }
  const inFolder = random() < 0.94;
  sessions.push({
    id: `asset-${String(index).padStart(5, "0")}`,
    name: `${pick(["Sensor", "Gateway", "Relay", "Bench", "Asset"])} ${index}`,
    pluginId: pick(protocols),
    endpoint: `${pick(["lab", "prod", "field"])}-${index % 251}.example.test:${2000 + (index % 600)}`,
    targetDigest: `digest-${String(index).padStart(5, "0")}`,
    folderId: inFolder ? pick(leafFolderIds) : null,
    favorite: random() < 0.12,
    tagIds,
    transferEnabled: random() < 0.35,
    transferProtocol: random() < 0.35 ? "sftp" : null,
    sendBarEnabled: random() < 0.25,
    createdAt: now - 100_000 + index,
    updatedAt: now - 50_000 + (index % 5000),
    lastUsedAt: random() < 0.45 ? now - Math.floor(random() * 86_400_000) : null,
    useCount: Math.floor(random() * 20),
    revision: 1 + (index % 5),
    definitionRevision: index % 3,
  });
}
const snapshot = { sequence: 42, folders, tags, sessions };
const before = JSON.stringify(snapshot);
const timings = {};

/* Runtime projection from mixed lifecycle tabs (connected/connecting/zombie/offline/restored). */
const tabs = [];
for (let index = 0; index < sessions.length; index += 1) {
  if (index % 7 !== 0 && index % 11 !== 0) continue;
  const session = sessions[index];
  const kind = index % 11;
  if (kind === 0) tabs.push({ savedSessionId: session.id, state: "connected" });
  else if (kind === 1) tabs.push({ savedSessionId: session.id, state: "connecting" });
  else if (kind === 2) tabs.push({ savedSessionId: session.id, state: "disconnecting" });
  else if (kind === 3) tabs.push({ savedSessionId: session.id, state: "disconnected" });
  else if (kind === 4) tabs.push({ savedSessionId: session.id, state: "disconnected", offlineOpened: true });
  else if (kind === 5) tabs.push({ savedSessionId: session.id, state: "connected", restored: true });
  else tabs.push({ savedSessionId: session.id, state: "disconnected" });
  if (index % 5 === 0) tabs.push({ savedSessionId: session.id, state: "connected" });
}
let started = performance.now();
const runtime = projectSessionRuntime(tabs);
timings.runtimeProjectionMs = Math.round((performance.now() - started) * 10) / 10;
assert.ok(Object.keys(runtime.activeBySavedId).length > 0);
for (const dead of tabs.filter(tab => tab.state === "disconnected" && !tab.offlineOpened && !tab.restored)) {
  if (runtime.activeBySavedId[dead.savedSessionId] === undefined) {
    assert.equal(runtime.statusBySavedId[dead.savedSessionId], "idle");
  }
}

/* One cached index shared by index/structure/search/projection. */
started = performance.now();
const index = getLibrarySnapshotIndex(snapshot);
timings.indexMs = Math.round((performance.now() - started) * 10) / 10;
assert.strictEqual(getLibrarySnapshotIndex(snapshot), index, "snapshot index is cached");
assert.strictEqual(buildFolderStructure(snapshot), index.structure, "folder structure reuses the snapshot index");
assert.equal(index.sessions.length, 10_000);
assert.equal(index.folders.length, 70);
assert.equal(index.tags.length, tagNames.length);
assert.equal(index.structure.rootFolderIds.length, 10);
assert.equal(index.sessionIdsByTagId.size, tags.length);
let indexedReferences = 0;
for (const tag of tags) indexedReferences += (index.sessionIdsByTagId.get(tag.id) ?? []).length;
const expectedReferences = sessions.reduce((total, session) => total + session.tagIds.length, 0);
assert.equal(indexedReferences, expectedReferences, "every session/tag reference is indexed once");
assert.equal(
  index.untaggedSessionIds.length,
  sessions.filter(session => session.tagIds.length === 0).length,
  "untagged membership matches sessions without known tags",
);
const pluginSessions = [...index.sessionIdsByPluginId.values()].reduce((total, ids) => total + ids.length, 0);
assert.equal(pluginSessions, 10_000);

/* Projection: every mode returns the complete, unique asset set without recursion issues. */
started = performance.now();
const allFolderRows = buildVisibleLibraryRows(snapshot, {
  viewMode: "folders",
  expandedFolderIds: folders.map(folder => folder.id),
});
timings.foldersAllExpandedMs = Math.round((performance.now() - started) * 10) / 10;
assert.equal(allFolderRows.filter(row => row.type === "folder").length, 70);
assert.equal(allFolderRows.filter(row => row.type === "session").length, 10_000);
assert.equal(new Set(allFolderRows.filter(row => row.type === "session").map(row => row.summary.id)).size, 10_000);
assert.equal(new Set(allFolderRows.map(row => row.key)).size, allFolderRows.length);

started = performance.now();
const flat = queryLibraryRows(snapshot, { viewMode: "flat", sortMode: "recent" });
timings.flatQueryMs = Math.round((performance.now() - started) * 10) / 10;
assert.equal(flat.filtering, false);
assert.equal(flat.rows.length, 10_000);
assert.equal(flat.visibleSessionIds.length, 10_000);

started = performance.now();
const tagRows = buildVisibleLibraryRows(snapshot, { viewMode: "tag" });
timings.tagRowsMs = Math.round((performance.now() - started) * 10) / 10;
const tagGroups = tagRows.filter(row => row.type === "group");
const tagSessionRows = tagRows.filter(row => row.type === "session");
assert.equal(tagGroups.reduce((total, row) => total + row.sessionCount, 0), tagSessionRows.length);
assert.equal(tagSessionRows.length, indexedReferences + index.untaggedSessionIds.length);
assert.equal(new Set(tagSessionRows.map(row => row.key)).size, tagSessionRows.length);
assert.equal(tagGroups.some(row => row.groupKey === "tag:__untagged__"), index.untaggedSessionIds.length > 0);

started = performance.now();
const protocolRows = buildVisibleLibraryRows(snapshot, { viewMode: "protocol" });
timings.protocolRowsMs = Math.round((performance.now() - started) * 10) / 10;
const protocolGroups = protocolRows.filter(row => row.type === "group");
assert.equal(protocolGroups.length, new Set(sessions.map(session => session.pluginId)).size);
assert.equal(protocolGroups.reduce((total, row) => total + row.sessionCount, 0), 10_000);
assert.equal(protocolRows.filter(row => row.type === "session").length, 10_000);

/* Query parity: indexed search equals the standalone summary search; filters respect index membership. */
const queries = [
  { query: "sensor 1" },
  { query: "type:ssh prod" },
  { filters: { tag: tags[4].name } },
  { filters: { tag: tags[0].name, favorite: true } },
  { filters: { folder: folders[0].name } },
  { query: "folder:Group favorite:true status:active" },
  { query: "status:connecting" },
];
for (const input of queries) {
  started = performance.now();
  const indexed = searchLibrarySessions(snapshot, input);
  timings[`search:${JSON.stringify(input)}`] = Math.round((performance.now() - started) * 10) / 10;
  const plain = searchSessionSummaries(sessions, input, { tags, folders });
  assert.deepEqual(
    indexed.map(result => [result.session.id, result.score]),
    plain.map(result => [result.session.id, result.score]),
    `indexed search parity for ${JSON.stringify(input)}`,
  );
  assert.strictEqual(getLibrarySnapshotIndex(snapshot), index, "query never replaces the snapshot index");
}
const byTag = searchLibrarySessions(snapshot, { filters: { tag: tags[4].name } });
assert.deepEqual(
  new Set(byTag.map(result => result.session.id)),
  new Set(index.sessionIdsByTagId.get(tags[4].id)),
  "tag filter returns exactly the indexed membership",
);
const byFolder = searchLibrarySessions(snapshot, { filters: { folder: folders[0].name } });
const expectedFolderIds = new Set(
  sessions
    .filter(session => session.folderId
      && isFolderOrDescendantOf(index.structure, session.folderId, folders[0].id))
    .map(session => session.id),
);
assert.deepEqual(new Set(byFolder.map(result => result.session.id)), expectedFolderIds);
const activeResults = searchLibrarySessions(snapshot, {
  filters: { status: "active" },
  ...runtime,
});
assert.deepEqual(
  new Set(activeResults.map(result => result.session.id)),
  new Set(sessions.filter(session =>
    resolveRuntimeStatus(session.id, runtime.activeBySavedId, runtime.statusBySavedId) === "active",
  ).map(session => session.id)),
  "status:active includes only active instances (no disconnected zombies)",
);
for (const result of activeResults) assert.ok((runtime.activeBySavedId[result.session.id] ?? 0) > 0);

const filtered = queryLibraryRows(snapshot, { query: "sensor", viewMode: "tag", ...runtime });
assert.equal(filtered.filtering, true);
assert.ok(filtered.visibleSessionIds.length > 0 && filtered.visibleSessionIds.length < 10_000);
assert.deepEqual(filtered.results.map(result => result.session.id), filtered.visibleSessionIds);
assert.strictEqual(getLibrarySnapshotIndex(snapshot), index, "queryLibraryRows reuses the snapshot-scoped index");

/* Selection: scope pruning, collapse-hidden tracking and set-based select-all on the filtered set. */
const scope = filtered.visibleSessionIds;
const scopeSet = new Set(scope);
const rawSelection = new Set(sessions.slice(0, 1200).map(session => session.id));
const pruned = pruneLibrarySelection(rawSelection, scope);
assert.deepEqual(new Set(pruned), new Set([...rawSelection].filter(id => scopeSet.has(id))));
assert.ok(pruned.size <= scope.length);
const rendered = scope.filter((_, position) => position % 3 === 0); // simulate collapsed groups
const summaryView = summarizeLibrarySelection(pruned, scope, rendered);
assert.deepEqual(summaryView.effectiveIds, [...pruned]);
const renderedSet = new Set(rendered);
const expectedHidden = [...pruned].filter(id => !renderedSet.has(id));
assert.deepEqual(summaryView.hiddenIds, expectedHidden);
assert.equal(summaryView.hiddenCount, expectedHidden.length);
assert.equal(summaryView.allRenderedSelected, pruned.size === renderedSet.size
  && [...renderedSet].every(id => pruned.has(id)));
assert.equal(areLibrarySelectionsEqual(pruned, pruned), true);
const sameCountDifferent = new Set(pruned);
for (const id of [...sameCountDifferent].slice(0, 1)) sameCountDifferent.delete(id);
const outsider = [...scopeSet].find(id => !sameCountDifferent.has(id));
if (outsider) sameCountDifferent.add(outsider);
if (sameCountDifferent.size === pruned.size) {
  const equal = [...sameCountDifferent].every(id => pruned.has(id));
  assert.equal(areLibrarySelectionsEqual(sameCountDifferent, pruned), equal);
}
const hiddenOnly = summarizeLibrarySelection(pruned, scope, []);
assert.equal(hiddenOnly.hiddenCount, pruned.size);
assert.equal(hiddenOnly.allRenderedSelected, false);
const allVisibleSelection = new Set(rendered);
const allVisibleView = summarizeLibrarySelection(allVisibleSelection, scope, rendered);
assert.equal(allVisibleView.allRenderedSelected, true);
assert.equal(allVisibleView.hiddenCount, 0);

assert.equal(JSON.stringify(snapshot), before, "10k hardening fixture never mutates the snapshot");
console.log(`hardening 10k timings (ms): ${JSON.stringify(timings)}`);
console.log("session-library-hardening: deterministic 10k index/query/projection/selection passed");

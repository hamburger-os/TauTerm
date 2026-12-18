import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import {
  PROTOCOL_GROUP_KEY_PREFIX,
  TAG_GROUP_KEY_PREFIX,
  UNTAGGED_TAG_GROUP_KEY,
  buildFolderStructure,
  buildLibrarySnapshotIndex,
  buildVisibleLibraryRows,
  compareNamesLexicographic,
  compareNatural,
  compareSessionSummaries,
  flattenFolderRows,
  getLibrarySnapshotIndex,
  isFolderOrDescendantOf,
  summarizeLibrary,
} from "../src/core/session-library-projection.ts";

const summary = (id, extra = {}) => ({
  id,
  name: id,
  pluginId: "ssh",
  endpoint: `${id}:22`,
  targetDigest: `digest-${id}`,
  folderId: null,
  favorite: false,
  tagIds: [],
  transferEnabled: false,
  transferProtocol: null,
  sendBarEnabled: false,
  createdAt: 100,
  updatedAt: 100,
  lastUsedAt: null,
  useCount: 0,
  revision: 1,
  definitionRevision: 1,
  ...extra,
});

const folder = (id, name = id, parentId = null, extra = {}) => ({
  id,
  name,
  parentId,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

const tag = (id, name = id, extra = {}) => ({ id, name, createdAt: 1, ...extra });

const makeSnapshot = ({ sessions = [], folders = [], tags = [] } = {}) => ({
  sequence: 1,
  folders,
  tags,
  sessions,
});

const describeRow = (row) => {
  if (row.type === "folder") return `F:${row.folder.id}@${row.depth}${row.expanded ? "+" : "-"}`;
  if (row.type === "session") return `S:${row.summary.id}@${row.depth}`;
  return `G:${row.groupKey}@${row.depth}${row.expanded ? "+" : "-"}`;
};

/* -------------------------------------------------------------------------- */
/* 1. Comparators are deterministic and locale-independent                     */
/* -------------------------------------------------------------------------- */
const naturalInput = ["file10", "file2", "File1", "file1", "file01", "file0", "file00"];
assert.deepEqual([...naturalInput].sort(compareNatural), [
  "file0",
  "file00",
  "File1",
  "file1",
  "file01",
  "file2",
  "file10",
]);
assert.deepEqual([...naturalInput].sort(compareNamesLexicographic), [
  "file0",
  "file00",
  "file01",
  "File1",
  "file1",
  "file10",
  "file2",
]);
assert.equal(compareNatural("alpha", "alpha"), 0);
assert.equal(compareNatural("alpha", "Alpha") > 0, true, "case-only difference stays total");
assert.equal(compareNamesLexicographic("alpha", "Alpha") > 0, true);
assert.equal(compareNatural("a1b2", "a1b10") < 0, true);
assert.equal(compareNamesLexicographic("a1b10", "a1b2") < 0, true);
assert.equal(compareNatural("10", "9") > 0, true);
assert.equal(compareNamesLexicographic("10", "9") < 0, true);
// Comparator antisymmetry on a deterministic pseudo-random sample.
let seed = 123456789;
const randomString = () => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  const alphabet = "abAB01239 -_é中";
  let value = "";
  const length = seed % 6;
  for (let index = 0; index < length; index += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    value += alphabet[seed % alphabet.length];
  }
  return value;
};
const sample = Array.from({ length: 80 }, randomString);
for (const left of sample) {
  for (const right of sample) {
    const negate = (value) => (value === 0 ? 0 : -value);
    assert.equal(Math.sign(compareNatural(left, right)), negate(Math.sign(compareNatural(right, left))), `antisymmetry ${left}/${right}`);
    assert.equal(Math.sign(compareNamesLexicographic(left, right)), negate(Math.sign(compareNamesLexicographic(right, left))));
  }
}

/* -------------------------------------------------------------------------- */
/* 2. Defensive folder structure: orphans, self-loops, cycles, duplicates      */
/* -------------------------------------------------------------------------- */
{
  const folders = [
    folder("root-a", "Alpha"),
    folder("child-a", "Beta", "root-a"),
    folder("grand", "Gamma", "child-a"),
    folder("orphan", "Orphan", "ghost-parent"),
    folder("orphan-root", "OrphanRoot", "missing"),
    folder("orphan-kid", "OrphanKid", "orphan-root"),
    folder("self", "Self", "self"),
    folder("cyc-a", "CycleA", "cyc-b"),
    folder("cyc-b", "CycleB", "cyc-a"),
    folder("cyc-child", "CycleChild", "cyc-a"),
    folder("c1", "Cycle1", "c2"),
    folder("c2", "Cycle2", "c3"),
    folder("c3", "Cycle3", "c1"),
    folder("dup", "First", null),
    folder("dup", "Second ignored", null),
    { id: "bad-parent-type", name: "Weird", parentId: 42 },
  ];
  const sessions = [
    summary("s-root", { folderId: null }),
    summary("s-a", { folderId: "root-a" }),
    summary("s-child", { folderId: "child-a" }),
    summary("s-grand", { folderId: "grand" }),
    summary("s-orphan-folder", { folderId: "ghost-folder" }),
    summary("s-dup", { folderId: "child-a", name: "First" }),
    summary("s-dup", { folderId: "grand", name: "Second ignored" }),
  ];
  const structure = buildFolderStructure({ folders, sessions });

  assert.equal(structure.folderById.size, 15, "duplicate folder id keeps first");
  assert.equal(structure.sessionById.size, 6, "duplicate session id keeps first");
  assert.deepEqual(structure.duplicateFolderIds, ["dup"]);
  assert.deepEqual(structure.duplicateSessionIds, ["s-dup"]);
  assert.equal(structure.folderById.get("dup").name, "First");
  assert.equal(structure.sessionById.get("s-dup").folderId, "child-a");
  assert.deepEqual(structure.orphanFolderIds, ["bad-parent-type", "orphan", "orphan-root"]);
  assert.deepEqual(structure.cycleBrokenFolderIds, ["c1", "cyc-a", "self"]);

  // Every folder is reachable from the root exactly once; broken cycles are rooted
  // at their smallest id; descendants of cycle members remain attached.
  const reachable = [];
  const stack = [...structure.rootFolderIds];
  while (stack.length > 0) {
    const id = stack.pop();
    reachable.push(id);
    stack.push(...(structure.childFolderIdsByFolderId.get(id) ?? []));
  }
  assert.equal(reachable.length, structure.folderById.size);
  assert.equal(new Set(reachable).size, structure.folderById.size);
  assert.equal(structure.effectiveParentByFolderId.get("self"), null);
  assert.equal(structure.effectiveParentByFolderId.get("cyc-a"), null);
  assert.equal(structure.effectiveParentByFolderId.get("cyc-b"), "cyc-a");
  assert.equal(structure.effectiveParentByFolderId.get("cyc-child"), "cyc-a");
  assert.equal(structure.effectiveParentByFolderId.get("c1"), null);
  assert.equal(structure.effectiveParentByFolderId.get("c3"), "c1");
  assert.equal(structure.effectiveParentByFolderId.get("c2"), "c3");
  assert.equal(structure.effectiveParentByFolderId.get("orphan"), null);
  assert.equal(structure.effectiveParentByFolderId.get("orphan-kid"), "orphan-root");
  assert.equal(structure.effectiveParentByFolderId.get("bad-parent-type"), null);

  // Sessions with unknown folder ids fall back to the root bucket; they never vanish.
  assert.equal(structure.effectiveFolderIdBySessionId.get("s-orphan-folder"), null);
  assert.deepEqual(new Set(structure.directSessionIdsByFolderId.get(null)), new Set(["s-root", "s-orphan-folder"]));
  assert.deepEqual(structure.directSessionIdsByFolderId.get("grand"), ["s-grand"]);

  assert.equal(isFolderOrDescendantOf(structure, "grand", "root-a"), true);
  assert.equal(isFolderOrDescendantOf(structure, "grand", "grand"), true);
  assert.equal(isFolderOrDescendantOf(structure, "root-a", "grand"), false);
  assert.equal(isFolderOrDescendantOf(structure, "cyc-child", "cyc-a"), true);
  assert.equal(isFolderOrDescendantOf(structure, "c2", "c1"), true);
  assert.equal(isFolderOrDescendantOf(structure, "missing", "root-a"), false);

  // flattening corrupt data terminates and yields each folder at most once.
  const allFolderIds = [...structure.folderById.keys()];
  const rows = flattenFolderRows({ folders, sessions }, { expandedFolderIds: allFolderIds });
  const folderRows = rows.filter(row => row.type === "folder");
  assert.equal(folderRows.length, structure.folderById.size);
  assert.equal(new Set(folderRows.map(row => row.folder.id)).size, folderRows.length);
  assert.equal(rows.filter(row => row.type === "session").length, structure.sessionById.size);
}

/* -------------------------------------------------------------------------- */
/* 3. flattenFolderRows: ordering, expansion, counts, derived activity         */
/* -------------------------------------------------------------------------- */
const treeFolders = [
  folder("f-a", "Alpha", null, { updatedAt: 10 }),
  folder("f-b", "Beta", null, { updatedAt: 20 }),
  folder("f-empty", "Empty", null, { updatedAt: 5 }),
  folder("fa-2", "Item2", "f-a", { updatedAt: 7 }),
  folder("fa-10", "Item10", "f-a", { updatedAt: 9 }),
  folder("fa-2-1", "Deep", "fa-2", { updatedAt: 8 }),
];
const treeSessions = [
  summary("root-2", { name: "Root 2", lastUsedAt: 50 }),
  summary("root-10", { name: "Root 10", lastUsedAt: 5 }),
  summary("s-zed", { name: "Zed", folderId: "f-a", lastUsedAt: 100 }),
  summary("s-abe", { name: "Abe", folderId: "f-a", lastUsedAt: 40 }),
  summary("s-two", { name: "Two", folderId: "fa-2" }),
  summary("s-deep", { name: "Deep Session", folderId: "fa-2-1", lastUsedAt: 70 }),
  summary("s-ten", { name: "Ten", folderId: "fa-10" }),
];
const treeSnapshot = makeSnapshot({ sessions: treeSessions, folders: treeFolders });
const activeCounts = { "s-zed": 3, "root-2": 2, "s-abe": 1, "not-a-session": 9, negative: -2 };

// Collapsed by default: only root folders then root sessions.
{
  const rows = flattenFolderRows(treeSnapshot, { activeCountBySavedId: activeCounts });
  assert.deepEqual(rows.map(describeRow), [
    "F:f-a@0-",
    "F:f-b@0-",
    "F:f-empty@0-",
    "S:root-2@0",
    "S:root-10@0",
  ]);
  const alpha = rows[0];
  assert.equal(alpha.type, "folder");
  assert.equal(alpha.expanded, false);
  assert.equal(alpha.childCount, 4, "2 child folders + 2 direct sessions");
  assert.equal(alpha.assetCount, 5, "Abe, Zed, Two, Deep Session, Ten");
  assert.equal(alpha.folder, treeFolders[0]);
  assert.equal(rows[2].childCount, 0);
  assert.equal(rows[2].assetCount, 0);
  assert.equal(rows[3].activeCount, 2);
  assert.equal(rows[4].activeCount, 0);
}

// One level expanded: child folders first (natural: Item2 before Item10), then direct sessions.
{
  const rows = flattenFolderRows(treeSnapshot, {
    expandedFolderIds: ["f-a"],
    activeCountBySavedId: activeCounts,
  });
  assert.deepEqual(rows.map(describeRow), [
    "F:f-a@0+",
    "F:fa-2@1-",
    "F:fa-10@1-",
    "S:s-abe@1",
    "S:s-zed@1",
    "F:f-b@0-",
    "F:f-empty@0-",
    "S:root-2@0",
    "S:root-10@0",
  ]);
  const item2 = rows[1];
  assert.equal(item2.childCount, 2, "Deep folder + direct session Two");
  assert.equal(item2.assetCount, 2);
  assert.equal(rows[2].childCount, 1);
  assert.equal(rows[2].assetCount, 1);
  const abe = rows[3];
  assert.equal(abe.activeCount, 1);
  assert.equal(rows[4].activeCount, 3);
  assert.equal(rows[3].summary, treeSessions[3], "summary identity preserved");
  assert.equal(rows[3].key, "session:s-abe");
  assert.equal(rows[0].key, "folder:f-a");
  // expandedFolderIds accepts a Set too.
  const setRows = flattenFolderRows(treeSnapshot, { expandedFolderIds: new Set(["f-a"]) });
  assert.deepEqual(setRows.map(describeRow), rows.map(describeRow));
}

// Deep expansion: depth increases per level; session depth = parent folder depth + 1.
{
  const rows = flattenFolderRows(treeSnapshot, { expandedFolderIds: new Set(["f-a", "fa-2", "fa-2-1"]) });
  assert.deepEqual(rows.map(describeRow), [
    "F:f-a@0+",
    "F:fa-2@1+",
    "F:fa-2-1@2+",
    "S:s-deep@3",
    "S:s-two@2",
    "F:fa-10@1-",
    "S:s-abe@1",
    "S:s-zed@1",
    "F:f-b@0-",
    "F:f-empty@0-",
    "S:root-2@0",
    "S:root-10@0",
  ]);
  const deep = rows[2];
  assert.equal(deep.childCount, 1);
  assert.equal(deep.assetCount, 1);
  assert.equal(rows[1].assetCount, 2);
}

// "name" mode: plain lexicographic (Item10 before Item2; Root 10 before Root 2).
{
  const rows = flattenFolderRows(treeSnapshot, {
    expandedFolderIds: ["f-a"],
    sortMode: "name",
  });
  assert.deepEqual(rows.map(describeRow), [
    "F:f-a@0+",
    "F:fa-10@1-",
    "F:fa-2@1-",
    "S:s-abe@1",
    "S:s-zed@1",
    "F:f-b@0-",
    "F:f-empty@0-",
    "S:root-10@0",
    "S:root-2@0",
  ]);
}

// "recent" mode: sessions by lastUsedAt desc, folders by updatedAt desc, ties natural.
{
  const rows = flattenFolderRows(treeSnapshot, {
    expandedFolderIds: ["f-a"],
    sortMode: "recent",
  });
  assert.deepEqual(rows.map(describeRow), [
    "F:f-b@0-",      // updatedAt 20
    "F:f-a@0+",      // updatedAt 10
    "F:fa-10@1-",    // updatedAt 9
    "F:fa-2@1-",     // updatedAt 7
    "S:s-zed@1",     // lastUsedAt 100
    "S:s-abe@1",     // lastUsedAt 40
    "F:f-empty@0-",  // updatedAt 5
    "S:root-2@0",    // lastUsedAt 50
    "S:root-10@0",   // lastUsedAt 5
  ]);
  // Compare session helper directly: unused lastUsedAt sorts last, then natural name.
  const ordered = [summary("x", { name: "Zeta", lastUsedAt: null }), summary("y", { name: "Alpha", lastUsedAt: null }), summary("z", { name: "Mid", lastUsedAt: 1 })]
    .sort((left, right) => compareSessionSummaries(left, right, "recent"))
    .map(item => item.name);
  assert.deepEqual(ordered, ["Mid", "Alpha", "Zeta"]);
}

// Filtering: only matches stay, ancestors auto-expand, counts describe visible subset.
{
  const rows = flattenFolderRows(treeSnapshot, {
    visibleSessionIds: ["s-deep"],
    activeCountBySavedId: activeCounts,
  });
  assert.deepEqual(rows.map(describeRow), [
    "F:f-a@0+",
    "F:fa-2@1+",
    "F:fa-2-1@2+",
    "S:s-deep@3",
  ]);
  assert.equal(rows[0].childCount, 1, "only Item2 remains as direct child");
  assert.equal(rows[0].assetCount, 1);
  assert.equal(rows[1].childCount, 1);
  assert.equal(rows[2].childCount, 1);
  assert.equal(rows[2].assetCount, 1);
  const withRoot = flattenFolderRows(treeSnapshot, { visibleSessionIds: new Set(["s-abe", "root-10"]) });
  assert.deepEqual(withRoot.map(describeRow), [
    "F:f-a@0+",
    "S:s-abe@1",
    "S:root-10@0",
  ]);
  assert.equal(withRoot[0].childCount, 1, "non-matching child folders pruned");
  assert.equal(withRoot[0].assetCount, 1);
  assert.deepEqual(flattenFolderRows(treeSnapshot, { visibleSessionIds: [] }), []);
  // An explicit id set containing every session behaves like a filter: all folders expand.
  const allIds = new Set(treeSessions.map(session => session.id));
  const expandedAll = flattenFolderRows(treeSnapshot, { visibleSessionIds: allIds });
  assert.equal(expandedAll.filter(row => row.type === "folder").every(row => row.expanded), true);
  assert.equal(expandedAll.filter(row => row.type === "session").length, treeSessions.length);
}

// Snapshot inputs are never mutated by flatten/sort.
{
  const before = JSON.stringify(treeSnapshot);
  flattenFolderRows(treeSnapshot, { expandedFolderIds: ["f-a", "fa-2", "fa-2-1"], sortMode: "recent", activeCountBySavedId: activeCounts });
  buildVisibleLibraryRows(treeSnapshot, { viewMode: "flat", sortMode: "name" });
  assert.equal(JSON.stringify(treeSnapshot), before);
}

/* -------------------------------------------------------------------------- */
/* 4. View modes: flat / protocol / tag / folders                              */
/* -------------------------------------------------------------------------- */
const groupSessions = [
  summary("a", { name: "alpha", pluginId: "ssh", tagIds: ["t-red", "t-blue"], folderId: "f-x" }),
  summary("b", { name: "beta", pluginId: "serial", tagIds: [], folderId: null }),
  summary("c", { name: "gamma", pluginId: "ssh", tagIds: ["t-blue"], folderId: "f-x" }),
  summary("d", { name: "delta", pluginId: "ssh", tagIds: ["t-ghost"], folderId: null }),
  summary("e", { name: "epsilon", pluginId: "serial", tagIds: ["t-red", "t-ghost"], folderId: "f-x" }),
];
const groupSnapshot = makeSnapshot({
  sessions: groupSessions,
  folders: [folder("f-x", "X")],
  tags: [tag("t-red", "red"), tag("t-blue", "blue"), tag("t-empty", "unused")],
});
const groupActive = { a: 2, c: 1, e: 4 };

{
  // flat: all visible sessions sorted globally, depth 0, no folder/group rows.
  const natural = buildVisibleLibraryRows(groupSnapshot, { viewMode: "flat", activeCountBySavedId: groupActive });
  assert.deepEqual(natural.map(describeRow), [
    "S:a@0", "S:b@0", "S:d@0", "S:e@0", "S:c@0",
  ]);
  assert.equal(natural[0].activeCount, 2);
  assert.equal(natural[1].activeCount, 0);
  assert.equal(natural[0].key, "session:a");
  const filtered = buildVisibleLibraryRows(groupSnapshot, { viewMode: "flat", visibleSessionIds: ["c", "a"] });
  assert.deepEqual(filtered.map(describeRow), ["S:a@0", "S:c@0"]);
  const empty = buildVisibleLibraryRows(makeSnapshot(), { viewMode: "flat" });
  assert.deepEqual(empty, []);

  // natural vs name vs recent on numeric names.
  const numeric = makeSnapshot({
    sessions: [
      summary("n2", { name: "item2", pluginId: "p", lastUsedAt: 10 }),
      summary("n10", { name: "item10", pluginId: "p", lastUsedAt: 30 }),
      summary("n1", { name: "Item2", pluginId: "p", lastUsedAt: 20 }),
    ],
  });
  assert.deepEqual(buildVisibleLibraryRows(numeric, { viewMode: "flat", sortMode: "natural" }).map(r => r.summary.id), ["n1", "n2", "n10"]);
  assert.deepEqual(buildVisibleLibraryRows(numeric, { viewMode: "flat", sortMode: "name" }).map(r => r.summary.id), ["n10", "n1", "n2"]);
  assert.deepEqual(buildVisibleLibraryRows(numeric, { viewMode: "flat", sortMode: "recent" }).map(r => r.summary.id), ["n10", "n1", "n2"]);
}

{
  // protocol: groups sorted by pluginId, only non-empty groups, sessions depth 1.
  const rows = buildVisibleLibraryRows(groupSnapshot, { viewMode: "protocol", activeCountBySavedId: groupActive });
  assert.deepEqual(rows.map(describeRow), [
    "G:protocol:serial@0+",
    "S:b@1",
    "S:e@1",
    "G:protocol:ssh@0+",
    "S:a@1",
    "S:d@1",
    "S:c@1",
  ]);
  const serial = rows[0];
  assert.equal(serial.type, "group");
  assert.equal(serial.groupKey, `${PROTOCOL_GROUP_KEY_PREFIX}serial`);
  assert.equal(serial.key, serial.groupKey);
  assert.equal(serial.groupKind, "protocol");
  assert.equal(serial.pluginId, "serial");
  assert.equal(serial.tagId, null);
  assert.equal(serial.tagName, null);
  assert.equal(serial.depth, 0);
  assert.equal(serial.expanded, true);
  assert.equal(serial.sessionCount, 2);
  assert.equal(serial.activeCount, 4);
  assert.equal(rows[1].key, "session:protocol:serial:b");
  assert.equal(rows[1].depth, 1);
  const ssh = rows[3];
  assert.equal(ssh.sessionCount, 3);
  assert.equal(ssh.activeCount, 3);

  // Collapse hides session rows but keeps the group header.
  const collapsed = buildVisibleLibraryRows(groupSnapshot, {
    viewMode: "protocol",
    collapsedGroupKeys: ["protocol:ssh"],
  });
  assert.deepEqual(collapsed.map(describeRow), [
    "G:protocol:serial@0+",
    "S:b@1",
    "S:e@1",
    "G:protocol:ssh@0-",
  ]);
  assert.equal(collapsed[3].expanded, false);
  assert.equal(collapsed[3].sessionCount, 3);

  // Filtering removes empty groups entirely.
  const visible = buildVisibleLibraryRows(groupSnapshot, { viewMode: "protocol", visibleSessionIds: ["a", "c"] });
  assert.deepEqual(visible.map(describeRow), [
    "G:protocol:ssh@0+",
    "S:a@1",
    "S:c@1",
  ]);
  assert.equal(visible[0].sessionCount, 2);

  // No sessions at all => no groups.
  assert.deepEqual(buildVisibleLibraryRows(makeSnapshot({ tags: [tag("t1")] }), { viewMode: "protocol" }), []);
}

{
  // tag: sessions with several tags appear in each group (unique row keys);
  // sessions with unknown tag ids are untagged; empty tags are omitted; untagged last.
  const rows = buildVisibleLibraryRows(groupSnapshot, { viewMode: "tag", activeCountBySavedId: groupActive });
  assert.deepEqual(rows.map(describeRow), [
    "G:tag:t-blue@0+",
    "S:a@1",
    "S:c@1",
    "G:tag:t-red@0+",
    "S:a@1",
    "S:e@1",
    "G:tag:__untagged__@0+",
    "S:b@1",
    "S:d@1",
  ]);
  assert.equal(rows[0].groupKind, "tag");
  assert.equal(rows[0].tagId, "t-blue");
  assert.equal(rows[0].tagName, "blue");
  assert.equal(rows[0].pluginId, null);
  assert.equal(rows[0].groupKey, `${TAG_GROUP_KEY_PREFIX}t-blue`);
  assert.equal(rows[0].sessionCount, 2);
  assert.equal(rows[0].activeCount, 3);
  assert.equal(rows[1].key, "session:tag:t-blue:a");
  const blueKeys = rows.filter(row => row.type === "session").slice(0, 2).map(row => row.key);
  assert.equal(new Set(rows.filter(row => row.type === "session").map(row => row.key)).size, rows.filter(row => row.type === "session").length);
  assert.deepEqual(blueKeys, ["session:tag:t-blue:a", "session:tag:t-blue:c"]);
  const redAlpha = rows[3 + 1];
  assert.equal(redAlpha.key, "session:tag:t-red:a");
  assert.notEqual(redAlpha.key, rows[1].key, "same session in two tag groups gets distinct row keys");
  const untagged = rows[6];
  assert.equal(untagged.key, UNTAGGED_TAG_GROUP_KEY);
  assert.equal(untagged.groupKey, UNTAGGED_TAG_GROUP_KEY);
  assert.equal(untagged.tagId, null);
  assert.equal(untagged.tagName, null);
  assert.equal(untagged.sessionCount, 2);
  assert.equal(untagged.activeCount, 0);

  // No empty tag group for t-empty.
  assert.equal(rows.some(row => row.groupKey === "tag:t-empty"), false);

  // Collapse untagged; filter keeps only matching groups.
  const collapsed = buildVisibleLibraryRows(groupSnapshot, {
    viewMode: "tag",
    collapsedGroupKeys: [UNTAGGED_TAG_GROUP_KEY],
  });
  assert.deepEqual(collapsed.slice(-1).map(describeRow), ["G:tag:__untagged__@0-"]);
  assert.equal(collapsed.filter(row => row.type === "session").length, 4);

  const filtered = buildVisibleLibraryRows(groupSnapshot, { viewMode: "tag", visibleSessionIds: ["a"] });
  assert.deepEqual(filtered.map(describeRow), [
    "G:tag:t-blue@0+",
    "S:a@1",
    "G:tag:t-red@0+",
    "S:a@1",
  ]);

  // Snapshot without any tags: everything is in the untagged group.
  const noTags = makeSnapshot({ sessions: [summary("x", { name: "x" }), summary("y", { name: "y" })] });
  const untaggedOnly = buildVisibleLibraryRows(noTags, { viewMode: "tag" });
  assert.deepEqual(untaggedOnly.map(describeRow), [
    "G:tag:__untagged__@0+",
    "S:x@1",
    "S:y@1",
  ]);
  assert.deepEqual(buildVisibleLibraryRows(noTags, { viewMode: "tag", visibleSessionIds: [] }), []);

  // Tags are ordered natural by name: "Item2" before "Item10" (tag names, not ids).
  const tagOrder = makeSnapshot({
    sessions: [summary("s", { name: "s", tagIds: ["t2", "t10"] })],
    tags: [tag("t2", "Item2"), tag("t10", "Item10")],
  });
  assert.deepEqual(buildVisibleLibraryRows(tagOrder, { viewMode: "tag" }).filter(r => r.type === "group").map(r => r.tagName), ["Item2", "Item10"]);
}

{
  // folders view through buildVisibleLibraryRows is flattenFolderRows; visible ids
  // auto-expand just like the direct call.
  const viaUnified = buildVisibleLibraryRows(treeSnapshot, {
    viewMode: "folders",
    expandedFolderIds: ["f-a"],
    activeCountBySavedId: activeCounts,
  });
  const direct = flattenFolderRows(treeSnapshot, { expandedFolderIds: ["f-a"], activeCountBySavedId: activeCounts });
  assert.deepEqual(viaUnified.map(describeRow), direct.map(describeRow));
  const filtered = buildVisibleLibraryRows(treeSnapshot, { viewMode: "folders", visibleSessionIds: ["s-deep"] });
  assert.deepEqual(filtered.map(describeRow), [
    "F:f-a@0+",
    "F:fa-2@1+",
    "F:fa-2-1@2+",
    "S:s-deep@3",
  ]);
  // Unknown mode falls back to folders (defensive for persisted UI preferences).
  const fallback = buildVisibleLibraryRows(groupSnapshot, { viewMode: "bogus-mode" });
  assert.equal(fallback.every(row => row.type !== "group"), true);
}

/* -------------------------------------------------------------------------- */
/* 4b. Snapshot-scoped index reused by structure/projection/query               */
/* -------------------------------------------------------------------------- */
{
  const index = getLibrarySnapshotIndex(groupSnapshot);
  assert.strictEqual(getLibrarySnapshotIndex(groupSnapshot), index, "same snapshot object reuses the cached index");
  assert.strictEqual(buildFolderStructure(groupSnapshot), index.structure, "folder structure comes from the shared index");
  assert.equal(index.searchTextBySessionId.get("a").name, "alpha");
  assert.equal(index.searchTextBySessionId.get("a").endpoint, "a:22");
  assert.equal(index.searchTextBySessionId.get("a").targetDigest, "digest-a");
  assert.deepEqual(index.sessionIdsByTagId.get("t-blue"), ["a", "c"]);
  assert.deepEqual(index.sessionIdsByTagId.get("t-red"), ["a", "e"]);
  assert.deepEqual(index.sessionIdsByTagId.get("t-ghost"), ["d", "e"], "unknown tag memberships are indexed but no group is emitted");
  assert.deepEqual(index.untaggedSessionIds, ["b", "d"], "only known tag ids count as tagged; unknown-only sessions are untagged");
  assert.deepEqual(index.sessionIdsByPluginId.get("ssh"), ["a", "c", "d"]);
  assert.deepEqual(index.sessionIdsByPluginId.get("serial"), ["b", "e"]);
  assert.deepEqual(index.sortedTags.map(item => item.name), ["blue", "red", "unused"]);
  assert.deepEqual(index.tags.map(item => item.id), ["t-red", "t-blue", "t-empty"], "snapshot order is preserved for raw tag membership");
  assert.deepEqual(index.tagIdsBySessionId.get("a"), ["t-red", "t-blue"]);

  // Tag/protocol rows built through the index are identical to the documented ordering.
  assert.deepEqual(buildVisibleLibraryRows(groupSnapshot, { viewMode: "tag" }).map(describeRow), [
    "G:tag:t-blue@0+", "S:a@1", "S:c@1",
    "G:tag:t-red@0+", "S:a@1", "S:e@1",
    "G:tag:__untagged__@0+", "S:b@1", "S:d@1",
  ]);
  assert.deepEqual(buildVisibleLibraryRows(groupSnapshot, { viewMode: "protocol" }).map(describeRow), [
    "G:protocol:serial@0+", "S:b@1", "S:e@1",
    "G:protocol:ssh@0+", "S:a@1", "S:d@1", "S:c@1",
  ]);
  // A fresh snapshot object gets a fresh index; the previous snapshot is untouched.
  const before = JSON.stringify(groupSnapshot);
  const nextSnapshot = makeSnapshot({
    sessions: [...groupSessions, summary("f", { name: "zeta", pluginId: "ssh", tagIds: ["t-blue"] })],
    folders: groupSnapshot.folders,
    tags: groupSnapshot.tags,
  });
  const nextIndex = getLibrarySnapshotIndex(nextSnapshot);
  assert.notStrictEqual(nextIndex, index);
  assert.deepEqual(nextIndex.sessionIdsByTagId.get("t-blue"), ["a", "c", "f"]);
  assert.deepEqual(index.sessionIdsByTagId.get("t-blue"), ["a", "c"], "old index is unaffected by a new snapshot");
  assert.equal(JSON.stringify(groupSnapshot), before, "building an index never mutates the snapshot");
  assert.deepEqual(buildLibrarySnapshotIndex(groupSnapshot).structure.folderById.size, index.structure.folderById.size);
}

/* -------------------------------------------------------------------------- */
/* 5. summarizeLibrary                                                          */
/* -------------------------------------------------------------------------- */
{
  const snapshot = makeSnapshot({
    folders: [folder("f1"), folder("f2"), folder("f1")],
    tags: [tag("t1"), tag("t2"), tag("t2")],
    sessions: [
      summary("s1", { name: "Bravo", favorite: true, tagIds: ["t1"], transferEnabled: true, sendBarEnabled: true, lastUsedAt: 100 }),
      summary("s2", { name: "Alpha", favorite: true, lastUsedAt: 300 }),
      summary("s3", { name: "Charlie", lastUsedAt: null }),
      summary("s1", { name: "Duplicate", favorite: false, lastUsedAt: 999 }),
    ],
  });
  const summaryResult = summarizeLibrary(snapshot);
  assert.equal(summaryResult.sessionCount, 3);
  assert.equal(summaryResult.folderCount, 2);
  assert.equal(summaryResult.tagCount, 2);
  assert.equal(summaryResult.favoriteCount, 2);
  assert.equal(summaryResult.taggedSessionCount, 1);
  assert.equal(summaryResult.transferEnabledCount, 1);
  assert.equal(summaryResult.sendBarEnabledCount, 1);
  assert.equal(summaryResult.lastUsedAt, 300);
  assert.deepEqual(summaryResult.recentSessions.map(session => session.id), ["s2", "s1"]);
  assert.deepEqual(summarizeLibrary(snapshot, { recentLimit: 1 }).recentSessions.map(session => session.id), ["s2"]);
  assert.deepEqual(summarizeLibrary(snapshot, { recentLimit: 0 }).recentSessions, []);
  assert.equal(summarizeLibrary(makeSnapshot()).lastUsedAt, null);
  assert.deepEqual(summarizeLibrary(makeSnapshot()).recentSessions, []);
  const tied = summarizeLibrary(makeSnapshot({
    sessions: [
      summary("b", { name: "beta", lastUsedAt: 50 }),
      summary("a", { name: "Alpha", lastUsedAt: 50 }),
      summary("c", { name: "gamma", lastUsedAt: 80 }),
    ],
  }));
  assert.deepEqual(tied.recentSessions.map(session => session.id), ["c", "a", "b"]);
}

/* -------------------------------------------------------------------------- */
/* 6. 10,000-session stress (functional; timings reported, no timing asserts)  */
/* -------------------------------------------------------------------------- */
{
  const sessions = [];
  const folders = [];
  const tags = [tag("t0", "prod"), tag("t1", "lab"), tag("t2", "serial"), tag("t3", "favorites"), tag("t4", "spare")];
  let sessionIndex = 0;
  for (let group = 1; group <= 10; group += 1) {
    folders.push(folder(`g${group}`, `Group ${group}`, null, { updatedAt: 100 + group }));
    for (let dept = 1; dept <= 10; dept += 1) {
      const deptId = `g${group}-d${dept}`;
      folders.push(folder(deptId, `Dept ${dept}`, `g${group}`, { updatedAt: 50 + dept }));
      for (let team = 1; team <= 10; team += 1) {
        const teamId = `${deptId}-t${team}`;
        folders.push(folder(teamId, `Team ${team}`, deptId, { updatedAt: 10 + team }));
        for (let member = 0; member < 10; member += 1) {
          sessionIndex += 1;
          const name = sessionIndex % 7 === 0 ? `Session ${sessionIndex}` : `Asset ${sessionIndex}`;
          sessions.push(summary(`s${sessionIndex}`, {
            name,
            pluginId: sessionIndex % 3 === 0 ? "ssh" : sessionIndex % 3 === 1 ? "serial" : "rdp",
            endpoint: `host-${(sessionIndex % 97) + 1}.example.com:${2000 + (sessionIndex % 500)}`,
            targetDigest: `digest-${String(sessionIndex).padStart(5, "0")}`,
            folderId: teamId,
            favorite: sessionIndex % 11 === 0,
            tagIds: sessionIndex % 4 === 0 ? ["t0", "t2"] : sessionIndex % 5 === 0 ? ["t1"] : sessionIndex % 6 === 0 ? ["t3", "t0"] : [],
            lastUsedAt: sessionIndex % 9 === 0 ? 1_700_000_000_000 - sessionIndex : null,
            updatedAt: 1_700_000_000_000 - sessionIndex,
          }));
        }
      }
    }
  }
  assert.equal(sessions.length, 10_000);
  assert.equal(folders.length, 1110);
  const bigSnapshot = makeSnapshot({ sessions, folders, tags });
  const before = JSON.stringify(bigSnapshot);

  const timings = {};
  let started = performance.now();
  const structure = buildFolderStructure(bigSnapshot);
  timings.structureMs = Math.round((performance.now() - started) * 10) / 10;

  assert.equal(structure.folderById.size, 1110);
  assert.equal(structure.sessionById.size, 10_000);
  assert.equal(structure.rootFolderIds.length, 10);
  assert.equal(structure.directSessionIdsByFolderId.get("g1-d1-t1").length, 10);

  // Warm run for the all-expanded folder tree.
  const allFolderIds = [...structure.folderById.keys()];
  flattenFolderRows(bigSnapshot, { expandedFolderIds: allFolderIds });
  started = performance.now();
  const expandedRows = flattenFolderRows(bigSnapshot, {
    expandedFolderIds: allFolderIds,
    activeCountBySavedId: { s1: 2, s500: 1 },
  });
  timings.foldersAllExpandedMs = Math.round((performance.now() - started) * 10) / 10;
  assert.equal(expandedRows.length, 1110 + 10_000);
  assert.equal(expandedRows.filter(row => row.type === "folder").length, 1110);
  assert.equal(expandedRows.filter(row => row.type === "session").length, 10_000);
  const keys = new Set(expandedRows.map(row => row.key));
  assert.equal(keys.size, expandedRows.length, "row keys unique across 11k rows");
  const seenSessions = new Set(expandedRows.filter(row => row.type === "session").map(row => row.summary.id));
  assert.equal(seenSessions.size, 10_000);
  const firstRoot = expandedRows[0];
  assert.equal(firstRoot.type, "folder");
  assert.equal(firstRoot.folder.id, "g1");
  assert.equal(firstRoot.depth, 0);
  assert.equal(firstRoot.expanded, true);
  assert.equal(firstRoot.childCount, 10);
  assert.equal(firstRoot.assetCount, 1000);
  const someTeam = expandedRows.find(row => row.type === "folder" && row.folder.id === "g5-d7-t3");
  assert.ok(someTeam);
  assert.equal(someTeam.depth, 2);
  assert.equal(someTeam.childCount, 10);
  assert.equal(someTeam.assetCount, 10);
  assert.equal(expandedRows.find(row => row.type === "session" && row.summary.id === "s1").activeCount, 2);
  assert.equal(expandedRows.find(row => row.type === "session" && row.summary.id === "s500").activeCount, 1);
  assert.equal(expandedRows.find(row => row.type === "session" && row.summary.id === "s2").activeCount, 0);

  // Collapsed root is O(root folders + root sessions).
  started = performance.now();
  const collapsedRows = flattenFolderRows(bigSnapshot, {});
  timings.foldersCollapsedMs = Math.round((performance.now() - started) * 10) / 10;
  assert.deepEqual(collapsedRows.map(row => row.type), Array(10).fill("folder"));

  started = performance.now();
  const flatRows = buildVisibleLibraryRows(bigSnapshot, { viewMode: "flat" });
  timings.flatMs = Math.round((performance.now() - started) * 10) / 10;
  assert.equal(flatRows.length, 10_000);
  assert.equal(flatRows.every(row => row.depth === 0 && row.type === "session"), true);
  const flatIds = new Set(flatRows.map(row => row.summary.id));
  assert.equal(flatIds.size, 10_000);

  started = performance.now();
  const protocolRows = buildVisibleLibraryRows(bigSnapshot, { viewMode: "protocol" });
  timings.protocolMs = Math.round((performance.now() - started) * 10) / 10;
  const protocolGroups = protocolRows.filter(row => row.type === "group");
  assert.deepEqual(protocolGroups.map(row => row.pluginId), ["rdp", "serial", "ssh"]);
  assert.equal(protocolGroups.reduce((total, row) => total + row.sessionCount, 0), 10_000);
  assert.equal(protocolRows.filter(row => row.type === "session").length, 10_000);

  started = performance.now();
  const tagRows = buildVisibleLibraryRows(bigSnapshot, { viewMode: "tag" });
  timings.tagMs = Math.round((performance.now() - started) * 10) / 10;
  const tagGroups = tagRows.filter(row => row.type === "group");
  assert.deepEqual(tagGroups.map(row => row.groupKey), ["tag:t3", "tag:t1", "tag:t0", "tag:t2", "tag:__untagged__"]);
  assert.equal(new Set(tagRows.filter(row => row.type === "session").map(row => row.key)).size, tagRows.filter(row => row.type === "session").length);

  // Filter to two matches deep in different subtrees: only their paths are emitted.
  started = performance.now();
  const filteredRows = flattenFolderRows(bigSnapshot, { visibleSessionIds: ["s1", "s10000"] });
  timings.foldersFilteredMs = Math.round((performance.now() - started) * 10) / 10;
  assert.deepEqual(filteredRows.filter(row => row.type === "session").map(row => row.summary.id), ["s1", "s10000"].sort((a, b) => Number(a.slice(1)) - Number(b.slice(1))));
  assert.equal(filteredRows.filter(row => row.type === "folder").length, 6, "3 ancestors for each of 2 sessions in different branches");

  started = performance.now();
  const summaryResult = summarizeLibrary(bigSnapshot);
  timings.summarizeMs = Math.round((performance.now() - started) * 10) / 10;
  assert.equal(summaryResult.sessionCount, 10_000);
  assert.equal(summaryResult.folderCount, 1110);
  assert.equal(summaryResult.tagCount, 5);
  assert.equal(summaryResult.recentSessions.length, 5);

  assert.equal(JSON.stringify(bigSnapshot), before, "10k projection must not mutate the snapshot");
  console.log(`projection 10k timings (ms): ${JSON.stringify(timings)}`);
  console.log("session-library-projection: order, tree defense, row counts, variants and 10k stress passed");
}

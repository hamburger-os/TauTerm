import assert from "node:assert/strict";
import {
  SESSION_LIBRARY_CHANGED_EVENT,
  SESSION_LIBRARY_VIEW_MODES,
  compareNaturalText,
  libraryNameKey,
  normalizeFolderName,
  normalizeLibraryName,
  normalizeTagName,
  readActiveCount,
} from "../src/core/session-library.ts";
import {
  applyLibraryChangeToSnapshot,
  changeReceived,
  initialSessionLibraryState,
  isLibraryChange,
  isLibrarySnapshot,
  loadFailed,
  resetSessionLibraryState,
  resyncRequested,
  selectLibraryStatus,
  selectLibrarySnapshot,
  selectResyncNeeded,
  sessionLibraryActions,
  sessionLibraryReducer,
  snapshotLoaded,
} from "../src/core/session-library-state.ts";
import {
  SESSION_MATCH_SCORE_EXACT,
  SESSION_MATCH_SCORE_PREFIX,
  SESSION_MATCH_SCORE_SUBSTRING,
  isSessionQueryFiltering,
  parseSessionQuery,
  projectSessionRuntime,
  queryLibraryRows,
  queryLibrarySessionIds,
  resolveRuntimeStatus,
  searchLibrarySessions,
  searchSessionSummaries,
  sessionRuntimeProjectionKey,
  tokenizeSessionQuery,
} from "../src/core/session-library-query.ts";
import {
  buildFolderStructure,
  getLibrarySnapshotIndex,
} from "../src/core/session-library-projection.ts";
import {
  areLibrarySelectionsEqual,
  pruneLibrarySelection,
  summarizeLibrarySelection,
} from "../src/core/session-library-selection.ts";
import {
  buildLibraryTagEditResult,
  computeLibraryTagPatch,
  computeLibraryTagStates,
} from "../src/core/session-library-batch.ts";
import { computeVirtualWindow } from "../src/core/virtual-window.ts";
import {
  allocateChannelIndex,
  areConnectionRefsEqual,
  connectionRefKey,
  createChannelConnectionRef,
  createChannelViewInstance,
  createRootConnectionRef,
  createRootViewInstance,
  createViewRefResolver,
  groupConnectionRefs,
  isValidConnectionRef,
  normalizeConnectionRef,
} from "../src/core/session-views.ts";
import {
  SESSION_LIBRARY_COMMANDS,
  createSessionLibraryService,
} from "../src/services/sessionLibraryService.ts";

const summary = (id, extra = {}) => ({
  id,
  name: id,
  pluginId: "ssh",
  endpoint: `${id}.example.com:22`,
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

const snapshot = (sequence, sessions = [], folders = [], tags = []) => ({
  sequence,
  folders,
  tags,
  sessions,
});

/* -------------------------------------------------------------------------- */
/* 1. Names + constants                                                        */
/* -------------------------------------------------------------------------- */
assert.equal(SESSION_LIBRARY_CHANGED_EVENT, "session-library-changed");
assert.deepEqual([...SESSION_LIBRARY_VIEW_MODES], ["folders", "protocol", "tag", "flat"]);
assert.equal(normalizeLibraryName("  Work   Stuff \t"), "Work Stuff");
assert.equal(
  normalizeLibraryName("Work\uFEFFStuff"),
  "Work\uFEFFStuff",
  "U+FEFF is not Unicode White_Space and must match Rust split_whitespace semantics",
);
assert.equal(normalizeLibraryName("Work\u0085Stuff"), "Work Stuff", "U+0085 is Unicode White_Space and collapses like Rust");
assert.equal(normalizeLibraryName("\u0085Work\u0085"), "Work", "U+0085 at the edges is trimmed like Rust split_whitespace");
assert.equal(
  normalizeLibraryName("\uFEFFWork\uFEFF"),
  "\uFEFFWork\uFEFF",
  "U+FEFF is not White_Space; Rust keeps it at the edges (JS trim must not be used)",
);
assert.equal(normalizeLibraryName("\uFEFF  Work  \uFEFF"), "\uFEFF Work \uFEFF");
assert.equal(normalizeLibraryName(" \u0085\uFEFF\u0085 "), "\uFEFF");
assert.equal(normalizeFolderName("  Work   Stuff \t"), "Work Stuff");
assert.equal(normalizeTagName("  my   tag "), "my tag");
assert.equal(libraryNameKey("  Work   Stuff "), "work stuff");
assert.equal(compareNaturalText("Item2", "Item10") < 0, true);
assert.equal(compareNaturalText("item2", "Item2") !== 0, true, "case differences stay deterministic");
assert.equal(compareNaturalText("alpha", "alpha"), 0);
assert.equal(readActiveCount({ a: 2, bad: -1, nan: Number.NaN }, "a"), 2);
assert.equal(readActiveCount({ a: 2, bad: -1, nan: Number.NaN }, "bad"), 0);
assert.equal(readActiveCount({ a: 2 }, "nan"), 0);
assert.equal(readActiveCount(undefined, "toString"), 0);

/* -------------------------------------------------------------------------- */
/* 2. Snapshot / sequence reducer                                             */
/* -------------------------------------------------------------------------- */
assert.deepEqual(initialSessionLibraryState, {
  status: "loading",
  snapshot: null,
  error: null,
  appliedSequence: 0,
  highestObservedSequence: 0,
  needsResync: false,
});
assert.equal(selectResyncNeeded(initialSessionLibraryState), false);
assert.equal(selectLibrarySnapshot(initialSessionLibraryState), null);
assert.equal(selectLibraryStatus(initialSessionLibraryState), "loading");

const snap1 = snapshot(1, [summary("a", { tagIds: ["t1"] }), summary("b")], [folder("f1")], [tag("t1")]);
assert.equal(isLibrarySnapshot(snap1), true);
assert.equal(isLibrarySnapshot({ sequence: 1, folders: [], tags: [], sessions: [{ name: "no-id" }] }), false);
assert.equal(isLibrarySnapshot({ sequence: -1, folders: [], tags: [], sessions: [] }), false);
assert.equal(isLibrarySnapshot({ sequence: 1.5, folders: [], tags: [], sessions: [] }), false);

let state = snapshotLoaded(initialSessionLibraryState, snap1);
assert.equal(state.status, "ready");
assert.equal(state.appliedSequence, 1);
assert.equal(state.snapshot, snap1);
assert.equal(state.error, null);
assert.equal(selectResyncNeeded(state), false);

// Invalid snapshot is ignored atomically.
assert.strictEqual(snapshotLoaded(state, { sequence: 5, folders: "bad", tags: [], sessions: [] }), state);

// Stale snapshot result (slow initial load) never overwrites newer state.
let advanced = changeReceived(state, {
  sequence: 2,
  kind: "session.rename",
  upsertedSessions: [summary("a", { name: "Alpha", tagIds: ["t1"] })],
});
assert.equal(advanced.appliedSequence, 2);
const stale = snapshotLoaded(advanced, snapshot(1, [summary("old")], [], []));
assert.strictEqual(stale, advanced, "snapshot.sequence < appliedSequence must be ignored");
assert.deepEqual(stale.snapshot.sessions.map(s => s.id), ["a", "b"]);

// Same-sequence snapshot replaces state (authoritative resync) and clears errors/resync flags.
let errorState = loadFailed(advanced, "library unavailable");
assert.equal(errorState.status, "error");
assert.equal(errorState.error, "library unavailable");
assert.equal(errorState.snapshot, advanced.snapshot, "load failure keeps last good snapshot");
assert.equal(selectLibraryStatus(errorState), "error");
const replacement = snapshot(2, [summary("c")], [], []);
const recovered = snapshotLoaded(errorState, replacement);
assert.equal(recovered.status, "ready");
assert.equal(recovered.error, null);
assert.equal(recovered.snapshot, replacement);
assert.equal(recovered.appliedSequence, 2);
assert.equal(selectResyncNeeded(recovered), false);
assert.strictEqual(snapshotLoaded(recovered, replacement), recovered, "idempotent identical snapshot");

// ---------------------------------------------------------------------------
// Delta application: one batch = one commit; ordering identity preserved.
// ---------------------------------------------------------------------------
const batchChange = {
  sequence: 2,
  kind: "batch",
  upsertedSessions: [summary("a", { name: "Alpha", favorite: true, tagIds: ["t1"] }), summary("c", { tagIds: ["t1"] })],
  removedSessionIds: [],
  upsertedFolders: [folder("f2", "Second")],
  removedFolderIds: [],
  upsertedTags: [tag("t2", "prod")],
  removedTagIds: [],
};
const afterBatch = changeReceived(state, batchChange);
assert.equal(afterBatch.appliedSequence, 2);
assert.equal(afterBatch.status, "ready");
assert.deepEqual(afterBatch.snapshot.sessions.map(s => s.id), ["a", "b", "c"], "existing position kept, new appended");
assert.equal(afterBatch.snapshot.sessions[0].name, "Alpha");
assert.equal(afterBatch.snapshot.sessions[1], snap1.sessions[1], "untouched entry keeps identity");
assert.deepEqual(afterBatch.snapshot.folders.map(f => f.id), ["f1", "f2"]);
assert.deepEqual(afterBatch.snapshot.tags.map(t => t.id), ["t1", "t2"]);

// Duplicate/stale delta is ignored with identity preserved (even if content differs).
assert.strictEqual(changeReceived(afterBatch, { ...batchChange, upsertedSessions: [summary("a", { name: "Stale" })] }), afterBatch);
assert.strictEqual(changeReceived(afterBatch, { sequence: 1, kind: "stale", removedSessionIds: ["a"] }), afterBatch);

// Tag deletion: removed tag disappears and is stripped from ALL sessions, including
// sessions upserted in the same event; unaffected sessions keep object identity.
const withTags = snapshot(3, [
  summary("s1", { tagIds: ["t1", "t2"] }),
  summary("s2", { tagIds: ["t2"] }),
  summary("s3", { tagIds: ["t1"] }),
], [], [tag("t1", "one"), tag("t2", "two")]);
const tagDeleteState = changeReceived(
  snapshotLoaded(initialSessionLibraryState, withTags),
  {
    sequence: 4,
    kind: "tag.delete",
    removedTagIds: ["t1"],
    upsertedSessions: [summary("s4", { tagIds: ["t1", "t2"] })],
  },
);
assert.equal(tagDeleteState.appliedSequence, 4);
assert.deepEqual(tagDeleteState.snapshot.tags.map(t => t.id), ["t2"]);
assert.deepEqual(tagDeleteState.snapshot.sessions.map(s => [s.id, s.tagIds]), [
  ["s1", ["t2"]],
  ["s2", ["t2"]],
  ["s3", []],
  ["s4", ["t2"]],
]);
assert.equal(tagDeleteState.snapshot.sessions[1], withTags.sessions[1], "session without removed tag keeps identity");
assert.notEqual(tagDeleteState.snapshot.sessions[0], withTags.sessions[0], "modified session is copied");
assert.deepEqual(withTags.sessions[0].tagIds, ["t1", "t2"], "input snapshot is never mutated");

// Tag rename/upsert keeps id and updates name; adding a brand-new tag and moving a session.
const tagRenameState = changeReceived(tagDeleteState, {
  sequence: 5,
  kind: "tag.rename",
  upsertedTags: [tag("t2", "production"), tag("t3", "new")],
  upsertedSessions: [summary("s2", { tagIds: ["t2", "t3"], folderId: "f9" })],
});
assert.deepEqual(tagRenameState.snapshot.tags.map(t => [t.id, t.name]), [["t2", "production"], ["t3", "new"]]);
assert.deepEqual(tagRenameState.snapshot.sessions.find(s => s.id === "s2").tagIds, ["t2", "t3"]);

// Removing an unreferenced tag must not discard session upserts/removals in the same event.
const unrelatedTagDelete = changeReceived(tagRenameState, {
  sequence: 6,
  kind: "tag.delete+session.upsert",
  removedTagIds: ["t-unused"],
  upsertedSessions: [summary("s5", { tagIds: ["t2"] })],
  removedSessionIds: ["s1"],
});
assert.deepEqual(unrelatedTagDelete.snapshot.sessions.map(s => s.id), ["s2", "s3", "s4", "s5"]);
assert.deepEqual(unrelatedTagDelete.snapshot.sessions.find(s => s.id === "s5").tagIds, ["t2"]);
assert.equal(unrelatedTagDelete.appliedSequence, 6);

// Removing sessions and folders; upsert wins over remove for the same id in one event.
const removeState = changeReceived(tagRenameState, {
  sequence: 6,
  kind: "delete",
  removedSessionIds: ["s1", "s3", "ghost"],
  removedFolderIds: ["f1"],
  upsertedFolders: [folder("f1", "Renamed not removed")],
});
assert.deepEqual(removeState.snapshot.sessions.map(s => s.id), ["s2", "s4"]);
assert.deepEqual(removeState.snapshot.folders.map(f => f.id), ["f1"]);
assert.equal(removeState.snapshot.folders[0].name, "Renamed not removed");

// applyLibraryChangeToSnapshot is usable standalone and monotonic in sequence.
const standalone = applyLibraryChangeToSnapshot(withTags, { sequence: 9, kind: "x", upsertedTags: [tag("t9")] });
assert.equal(standalone.sequence, 9);
assert.deepEqual(standalone.tags.map(t => t.id), ["t1", "t2", "t9"]);

// ---------------------------------------------------------------------------
// Gaps, resyncRequired, embedded snapshots
// ---------------------------------------------------------------------------
const base = snapshotLoaded(initialSessionLibraryState, snapshot(3, [summary("a")], [], []));
const gap = changeReceived(base, { sequence: 5, kind: "gap", upsertedSessions: [summary("b")] });
assert.equal(gap.needsResync, true);
assert.equal(gap.appliedSequence, 3, "gap keeps appliedSequence");
assert.equal(gap.snapshot, base.snapshot, "gap never partially applies");
assert.equal(selectResyncNeeded(gap), true);
// A later duplicate (<= applied) is still ignored; a later gap stays flagged.
assert.strictEqual(changeReceived(gap, { sequence: 3, kind: "dup" }), gap);
const gapAgain = changeReceived(gap, { sequence: 6, kind: "gap2", upsertedSessions: [summary("c")] });
assert.equal(gapAgain.needsResync, true);
assert.equal(gapAgain.appliedSequence, 3);
// Authoritative snapshot with seq >= applied clears resync.
const resynced = snapshotLoaded(gapAgain, snapshot(7, [summary("a"), summary("b"), summary("c")], [], []));
assert.equal(resynced.status, "ready");
assert.equal(resynced.appliedSequence, 7);
assert.equal(resynced.needsResync, false);
assert.deepEqual(resynced.snapshot.sessions.map(s => s.id), ["a", "b", "c"]);
// Older snapshot than applied is still ignored, even while needsResync is set.
const stillGap = snapshotLoaded(initialSessionLibraryState, snapshot(10, [summary("x")], [], []));
const ignoredOld = snapshotLoaded(stillGap, snapshot(9, [summary("y")], [], []));
assert.strictEqual(ignoredOld, stillGap);
assert.equal(ignoredOld.needsResync, false);

// resyncRequired never applies the delta and keeps appliedSequence.
const resyncRequired = changeReceived(resynced, {
  sequence: 8,
  kind: "resync",
  resyncRequired: true,
  upsertedSessions: [summary("ghost")],
});
assert.equal(resyncRequired.needsResync, true);
assert.equal(resyncRequired.appliedSequence, 7);
assert.equal(resyncRequired.snapshot, resynced.snapshot);

// resyncRequired with an embedded snapshot still reports resync instead of guessing.
const resyncWithSnapshot = changeReceived(resynced, {
  sequence: 8,
  kind: "resync",
  resyncRequired: true,
  snapshot: snapshot(8, [summary("embedded")], [], []),
});
assert.equal(resyncWithSnapshot.needsResync, true);
assert.equal(resyncWithSnapshot.snapshot, resynced.snapshot);
assert.equal(resyncWithSnapshot.appliedSequence, 7);

// Manual resyncRequested marks the flag without changing data; exact-next delta clears it.
const flagged = resyncRequested(resynced);
assert.equal(flagged.needsResync, true);
assert.equal(flagged.snapshot, resynced.snapshot);
assert.strictEqual(resyncRequested(flagged), flagged);
const afterManual = changeReceived(flagged, {
  sequence: 8,
  kind: "rename",
  upsertedSessions: [summary("a", { name: "A2" })],
});
assert.equal(afterManual.needsResync, false);
assert.equal(afterManual.appliedSequence, 8);
assert.equal(afterManual.snapshot.sessions[0].name, "A2");

// Embedded snapshot at the exact next sequence is applied atomically.
const embeddedState = changeReceived(resynced, {
  sequence: 8,
  kind: "snapshot",
  snapshot: snapshot(8, [summary("e1"), summary("e2")], [], []),
});
assert.equal(embeddedState.appliedSequence, 8);
assert.equal(embeddedState.needsResync, false);
assert.deepEqual(embeddedState.snapshot.sessions.map(s => s.id), ["e1", "e2"]);
assert.equal(embeddedState.status, "ready");
// Invalid/stale embedded snapshot: never applies, requests resync.
const staleEmbedded = changeReceived(resynced, {
  sequence: 8,
  kind: "snapshot",
  snapshot: snapshot(7, [summary("stale")], [], []),
});
assert.equal(staleEmbedded.needsResync, true);
assert.equal(staleEmbedded.appliedSequence, 7);
assert.equal(staleEmbedded.snapshot, resynced.snapshot);
const invalidEmbedded = changeReceived(resynced, {
  sequence: 8,
  kind: "snapshot",
  snapshot: { sequence: 8, folders: [], tags: [] },
});
assert.equal(invalidEmbedded.needsResync, true);
assert.equal(invalidEmbedded.appliedSequence, 7);

// Delta with no base snapshot cannot apply; it flags resync instead.
const deltaBeforeSnapshot = changeReceived(initialSessionLibraryState, {
  sequence: 1,
  kind: "delta",
  upsertedSessions: [summary("a")],
});
assert.equal(deltaBeforeSnapshot.snapshot, null);
assert.equal(deltaBeforeSnapshot.needsResync, true);
assert.equal(deltaBeforeSnapshot.appliedSequence, 0);
// A refresh snapshot that predates an observed commit (0 < watermark 1) must be
// rejected: accepting it would silently drop that commit and clear the resync.
const rejectedEarly = snapshotLoaded(deltaBeforeSnapshot, snapshot(0, [summary("z")], [], []));
assert.strictEqual(
  rejectedEarly,
  deltaBeforeSnapshot,
  "snapshot.sequence < highestObservedSequence must be ignored even when status is still loading",
);
assert.equal(rejectedEarly.status, "loading");
assert.equal(rejectedEarly.snapshot, null);
assert.equal(rejectedEarly.needsResync, true, "a lagging snapshot can never clear needsResync");
assert.equal(rejectedEarly.highestObservedSequence, 1);
// Once the snapshot covers every observed sequence, resync clears and it is ready.
const recoveredEarly = snapshotLoaded(deltaBeforeSnapshot, snapshot(1, [summary("z")], [], []));
assert.equal(recoveredEarly.status, "ready");
assert.equal(recoveredEarly.needsResync, false);
assert.equal(recoveredEarly.appliedSequence, 1);
assert.equal(recoveredEarly.highestObservedSequence, 1);

// ---------------------------------------------------------------------------
// Regression (Q8): a resync refresh in flight must never drop a newer commit.
// Sequence 10 applied -> gap event 12 triggers a refresh (which reads 12) ->
// commit 13 arrives while the refresh is in flight -> the stale refresh snapshot
// 12 must be rejected and a follow-up fetch must be issued by the owner.
// ---------------------------------------------------------------------------
const at10 = snapshotLoaded(initialSessionLibraryState, snapshot(10, [summary("s10")], [], []));
assert.equal(at10.appliedSequence, 10);
assert.equal(at10.highestObservedSequence, 10);
assert.equal(at10.needsResync, false);

const gap12 = changeReceived(at10, { sequence: 12, kind: "gap", upsertedSessions: [summary("s12")] });
assert.notStrictEqual(gap12, at10);
assert.equal(gap12.appliedSequence, 10, "a gap never applies the delta");
assert.equal(gap12.highestObservedSequence, 12, "a gap event advances the observation watermark");
assert.equal(gap12.needsResync, true);
assert.equal(gap12.snapshot, at10.snapshot, "a gap keeps the last good snapshot");

// While needsResync is already true, every newer observed sequence still advances
// the watermark and returns a new state so the owner can queue a follow-up refresh.
const newerDuringResync = changeReceived(gap12, { sequence: 13, kind: "session.rename", upsertedSessions: [summary("s13")] });
assert.notStrictEqual(newerDuringResync, gap12, "a newer sequence during a pending resync must be observable to the owner");
assert.equal(newerDuringResync.appliedSequence, 10);
assert.equal(newerDuringResync.highestObservedSequence, 13);
assert.equal(newerDuringResync.needsResync, true);
assert.equal(newerDuringResync.snapshot, at10.snapshot, "observed-but-gapped deltas are never partially applied");
// Replayed/duplicate events neither advance the watermark nor force a state change.
assert.strictEqual(changeReceived(newerDuringResync, { sequence: 13, kind: "session.rename" }), newerDuringResync);
assert.strictEqual(changeReceived(newerDuringResync, { sequence: 12, kind: "gap" }), newerDuringResync);
assert.strictEqual(changeReceived(newerDuringResync, { sequence: 10, kind: "stale" }), newerDuringResync);

// The in-flight refresh read snapshot 12 before commit 13; it lags the watermark
// and must be rejected atomically, keeping needsResync open for the follow-up.
const staleRefresh12 = snapshotLoaded(newerDuringResync, snapshot(12, [summary("s10"), summary("s12")], [], []));
assert.strictEqual(
  staleRefresh12,
  newerDuringResync,
  "snapshot.sequence < highestObservedSequence must be ignored while needsResync is true",
);
assert.equal(staleRefresh12.needsResync, true, "a lagging refresh snapshot never clears needsResync");
assert.equal(staleRefresh12.appliedSequence, 10);
assert.equal(staleRefresh12.highestObservedSequence, 13);
assert.equal(staleRefresh12.snapshot, at10.snapshot, "the stale refresh snapshot never replaces the catalog");

// The follow-up refresh returns the authoritative snapshot covering commit 13.
const resynced13 = snapshotLoaded(
  staleRefresh12,
  snapshot(13, [summary("s10"), summary("s12"), summary("s13")], [], []),
);
assert.equal(resynced13.status, "ready");
assert.equal(resynced13.appliedSequence, 13, "the follow-up snapshot folds in the commit that arrived during the refresh");
assert.equal(resynced13.highestObservedSequence, 13);
assert.equal(resynced13.needsResync, false);
assert.deepEqual(resynced13.snapshot.sessions.map(s => s.id), ["s10", "s12", "s13"]);
assert.strictEqual(snapshotLoaded(resynced13, resynced13.snapshot), resynced13, "identical snapshot at the watermark stays idempotent");

// resyncRequired events while needsResync is already true behave the same way.
const flaggedResync15 = changeReceived(resynced13, { sequence: 15, kind: "resync", resyncRequired: true });
assert.equal(flaggedResync15.appliedSequence, 13);
assert.equal(flaggedResync15.highestObservedSequence, 15);
assert.equal(flaggedResync15.needsResync, true);
const flaggedResync16 = changeReceived(flaggedResync15, { sequence: 16, kind: "resync", resyncRequired: true });
assert.notStrictEqual(flaggedResync16, flaggedResync15, "a newer resync event must still raise the watermark");
assert.equal(flaggedResync16.appliedSequence, 13);
assert.equal(flaggedResync16.highestObservedSequence, 16);
assert.equal(flaggedResync16.needsResync, true);
const staleResyncSnapshot = snapshotLoaded(flaggedResync16, snapshot(15, [summary("stale15")], [], []));
assert.strictEqual(staleResyncSnapshot, flaggedResync16, "a stale snapshot after a newer resync event is rejected");
assert.equal(staleResyncSnapshot.needsResync, true);
const coveredResyncSnapshot = snapshotLoaded(flaggedResync16, snapshot(16, [summary("fresh16")], [], []));
assert.equal(coveredResyncSnapshot.appliedSequence, 16);
assert.equal(coveredResyncSnapshot.highestObservedSequence, 16);
assert.equal(coveredResyncSnapshot.needsResync, false);
assert.deepEqual(coveredResyncSnapshot.snapshot.sessions.map(s => s.id), ["fresh16"]);

// A late, exact-next delta fills only its own gap: it can never clear needsResync
// while a higher sequence has already been observed and remains unapplied.
const lateFill11 = changeReceived(gap12, { sequence: 11, kind: "late", upsertedSessions: [summary("s11")] });
assert.equal(lateFill11.appliedSequence, 11);
assert.equal(lateFill11.highestObservedSequence, 12);
assert.equal(lateFill11.needsResync, true, "event 12 is still observed but unapplied");
const caughtUp12 = changeReceived(lateFill11, { sequence: 12, kind: "catch-up", upsertedSessions: [summary("s12")] });
assert.equal(caughtUp12.appliedSequence, 12);
assert.equal(caughtUp12.highestObservedSequence, 12);
assert.equal(caughtUp12.needsResync, false, "contiguous replay of every observed sequence clears the resync flag");

// Embedded snapshots are held to the same watermark. Event 11 fills the gap next
// to applied 10, but an embedded snapshot at 11 still lags the observed gap event
// 12 and must not replace the catalog or clear needsResync.
const embeddedLagging12 = changeReceived(gap12, {
  sequence: 11,
  kind: "embedded",
  upsertedSessions: [summary("s11")],
  snapshot: snapshot(11, [summary("embedded11")], [], []),
});
assert.equal(embeddedLagging12.appliedSequence, 10);
assert.equal(embeddedLagging12.highestObservedSequence, 12);
assert.equal(embeddedLagging12.needsResync, true);
assert.equal(embeddedLagging12.snapshot, at10.snapshot, "an embedded snapshot below the watermark is never applied");
// An embedded snapshot that covers the event and the watermark is applied atomically.
const embeddedCovering12 = changeReceived(gap12, {
  sequence: 11,
  kind: "embedded",
  upsertedSessions: [summary("s11")],
  snapshot: snapshot(12, [summary("embedded12")], [], []),
});
assert.equal(embeddedCovering12.appliedSequence, 12);
assert.equal(embeddedCovering12.highestObservedSequence, 12);
assert.equal(embeddedCovering12.needsResync, false);
assert.equal(embeddedCovering12.snapshot.sessions[0].id, "embedded12");

// A delta received while status=error (retained snapshot) may still advance the
// catalog on an exact contiguous sequence, but does not hide the load error.
const erroredWithOld = loadFailed(base, "reload failed");
const deltaDuringError = changeReceived(erroredWithOld, {
  sequence: 4,
  kind: "rename",
  upsertedSessions: [summary("a", { name: "A-renamed" })],
});
assert.equal(deltaDuringError.status, "error");
assert.equal(deltaDuringError.error, "reload failed");
assert.equal(deltaDuringError.snapshot.sessions[0].name, "A-renamed");
assert.equal(deltaDuringError.appliedSequence, 4);
// Only a new accepted snapshot clears the error.
const errorCleared = snapshotLoaded(deltaDuringError, snapshot(4, [summary("fresh")], [], []));
assert.equal(errorCleared.status, "ready");
assert.equal(errorCleared.error, null);

// Malformed changes are ignored.
for (const bad of [
  null,
  { sequence: -1 },
  { sequence: 2.5 },
  { sequence: 5, removedSessionIds: "a" },
  { sequence: 5, upsertedSessions: [{ name: "missing id" }] },
  { sequence: 99, upsertedSessions: [{ name: "missing id" }] },
]) {
  assert.equal(isLibraryChange(bad), false, `bad change rejected: ${JSON.stringify(bad)}`);
  assert.strictEqual(changeReceived(resynced, bad), resynced);
}
assert.equal(resynced.highestObservedSequence, 7, "malformed events never advance the watermark");

// Action creators + reducer wiring + reset.
let reduced = sessionLibraryReducer(initialSessionLibraryState, sessionLibraryActions.snapshotLoaded(snap1));
assert.equal(reduced.status, "ready");
reduced = sessionLibraryReducer(reduced, sessionLibraryActions.loadFailed("boom"));
assert.equal(reduced.status, "error");
assert.equal(reduced.snapshot, snap1);
reduced = sessionLibraryReducer(reduced, sessionLibraryActions.changeReceived({ sequence: 2, kind: "x" }));
assert.equal(reduced.appliedSequence, 2);
reduced = sessionLibraryReducer(reduced, sessionLibraryActions.resyncRequested());
assert.equal(reduced.needsResync, true);
reduced = sessionLibraryReducer(reduced, sessionLibraryActions.reset());
assert.equal(reduced, resetSessionLibraryState());
assert.equal(reduced.status, "loading");
assert.equal(reduced.snapshot, null);

/* -------------------------------------------------------------------------- */
/* 3. Query parsing                                                            */
/* -------------------------------------------------------------------------- */
assert.deepEqual(tokenizeSessionQuery('tag:"my tag" folder:\'Work Stuff\' "exact phrase" host:22'), [
  "tag:my tag",
  "folder:Work Stuff",
  "exact phrase",
  "host:22",
]);
assert.deepEqual(tokenizeSessionQuery('a "b \\"quoted\\" c"  d'), ["a", 'b "quoted" c', "d"]);

const parsed = parseSessionQuery('  ssh   prod  tag:"my tag" folder:Work status:ACTIVE favorite:yes is:favorite type:SSH status:connecting tag:  is:unknown  ');
assert.deepEqual(parsed.keywords, ["ssh", "prod"]);
assert.deepEqual(parsed.filters.types, ["SSH"]);
assert.deepEqual(parsed.filters.tags, ["my tag"]);
assert.deepEqual(parsed.filters.folders, ["Work"]);
assert.deepEqual(parsed.filters.statuses, ["active", "connecting"]);
assert.deepEqual(parsed.filters.favorites, [true, true]);
assert.equal(parsed.unsatisfiable, false);
assert.equal(isSessionQueryFiltering(parsed), true);

const emptyFilters = parseSessionQuery('tag: folder:"" status: favorite: type:   is:favorite');
assert.deepEqual(emptyFilters.keywords, []);
assert.deepEqual(emptyFilters.filters.tags, []);
assert.deepEqual(emptyFilters.filters.folders, []);
assert.deepEqual(emptyFilters.filters.statuses, []);
assert.deepEqual(emptyFilters.filters.favorites, [true]);
assert.equal(isSessionQueryFiltering(emptyFilters), true);

assert.equal(isSessionQueryFiltering(parseSessionQuery("   ")), false);
assert.equal(isSessionQueryFiltering(parseSessionQuery('tag: folder:"" status:')), false, "valueless filters do not participate");
assert.equal(parseSessionQuery("status:bogus").unsatisfiable, true);
assert.equal(parseSessionQuery("favorite:maybe").unsatisfiable, true);
assert.equal(parseSessionQuery("is:something").unsatisfiable, false);
assert.deepEqual(parseSessionQuery("is:something").keywords, [], "unknown is:* ignored");
assert.deepEqual(parseSessionQuery("port:22 host:ssh").keywords, ["port:22", "host:ssh"], "unknown key:value is a keyword");
assert.deepEqual(parseSessionQuery("ssh SSH ssh").keywords, ["ssh"], "duplicate keywords deduped");

const combined = parseSessionQuery("prod", {
  type: "serial",
  tag: "blue",
  folder: "Lab",
  status: "idle",
  favorite: false,
});
assert.deepEqual(combined.keywords, ["prod"]);
assert.deepEqual(combined.filters.types, ["serial"]);
assert.deepEqual(combined.filters.tags, ["blue"]);
assert.deepEqual(combined.filters.folders, ["Lab"]);
assert.deepEqual(combined.filters.statuses, ["idle"]);
assert.deepEqual(combined.filters.favorites, [false]);
assert.deepEqual(parseSessionQuery("", { type: "  ", favorite: undefined }).filters.types, []);
assert.equal(isSessionQueryFiltering(parseSessionQuery("", { type: "", tag: " " })), false);

/* -------------------------------------------------------------------------- */
/* 4. Search scoring + tie-breakers + filters                                  */
/* -------------------------------------------------------------------------- */
const libFolders = [
  folder("f-ops", "Ops"),
  folder("f-ops-prod", "Prod", "f-ops"),
  folder("f-lab", "Lab"),
  folder("f-lab-a", "Alpha Lab", "f-lab"),
  folder("f-orphan", "Loose", "missing-parent"),
];
const libTags = [tag("t-blue", "blue"), tag("t-red", "red"), tag("t-my", "my tag")];
const libSessions = [
  summary("s-exact", { name: "ssh", endpoint: "host:22", targetDigest: "d1" }),
  summary("s-prefix", { name: "ssh-prod", endpoint: "prod:22", targetDigest: "d2" }),
  summary("s-sub", { name: "my-ssh-box", endpoint: "box:22", targetDigest: "d3" }),
  summary("s-id", { name: "Zed", endpoint: "z:22", targetDigest: "needle-digest" }),
  summary("s-endpoint", { name: "Yed", endpoint: "ssh://jump.example:2222", targetDigest: "d5" }),
];
const lib = snapshot(1, libSessions, libFolders, libTags);

const ranked = searchLibrarySessions(lib, { query: "ssh" });
assert.deepEqual(ranked.map(r => r.session.id), ["s-exact", "s-prefix", "s-endpoint", "s-sub"]);
assert.deepEqual(ranked.map(r => r.score), [
  SESSION_MATCH_SCORE_EXACT,
  SESSION_MATCH_SCORE_PREFIX,
  SESSION_MATCH_SCORE_PREFIX,
  SESSION_MATCH_SCORE_SUBSTRING,
]);
assert.equal(SESSION_MATCH_SCORE_EXACT > SESSION_MATCH_SCORE_PREFIX, true);
assert.equal(SESSION_MATCH_SCORE_PREFIX > SESSION_MATCH_SCORE_SUBSTRING, true);

// id / endpoint / digest are all searched; exact matches on any field score 100.
assert.deepEqual(searchLibrarySessions(lib, { query: "S-EXACT" }).map(r => [r.session.id, r.score]), [["s-exact", 100]]);
assert.deepEqual(searchLibrarySessions(lib, { query: "needle-digest" }).map(r => [r.session.id, r.score]), [["s-id", 100]]);
assert.deepEqual(searchLibrarySessions(lib, { query: "jump.example" }).map(r => [r.session.id, r.score]), [["s-endpoint", SESSION_MATCH_SCORE_SUBSTRING]]);

// Multi-keyword AND + additive score: "prod ssh" scores s-prefix as prefix ssh (10)
// + prefix endpoint prod (10); every keyword must hit at least one field.
const multi = searchLibrarySessions(lib, { query: "ssh prod" });
assert.deepEqual(multi.map(r => [r.session.id, r.score]), [["s-prefix", 20]]);

// Quoted multi-word keyword.
const spaced = snapshot(1, [summary("m1", { name: "My Server" }), summary("m2", { name: "My Other Server" })], [], []);
assert.deepEqual(searchLibrarySessions(spaced, { query: '"my server"' }).map(r => r.session.id), ["m1"]);

// Tie-break order: activity count, status, favorite, lastUsedAt desc, natural name, id.
const ties = snapshot(1, [
  summary("t-idle-fav", { name: "Tie", favorite: true, lastUsedAt: 100 }),
  summary("t-active-1", { name: "Tie", lastUsedAt: 1 }),
  summary("t-active-2", { name: "Tie", favorite: true, lastUsedAt: 2 }),
  summary("t-connecting", { name: "Tie", favorite: true, lastUsedAt: 999 }),
  summary("t-fav-new", { name: "Tie", favorite: true, lastUsedAt: 500 }),
  summary("t-plain-new", { name: "Tie", lastUsedAt: 600 }),
], [], []);
const tieResult = searchSessionSummaries(ties.sessions, {
  query: "tie",
  activeBySavedId: { "t-active-1": 1, "t-active-2": 2, "t-connecting": 1 },
  statusBySavedId: { "t-connecting": "connecting" },
});
assert.deepEqual(tieResult.map(r => r.session.id), [
  "t-active-2",     // 2 active
  "t-active-1",     // 1 active, favorite false, recent 1
  "t-connecting",   // 1 active but connecting status ranks below active; favorite + newest
  "t-fav-new",      // idle, favorite, recent 500
  "t-idle-fav",     // idle, favorite, recent 100
  "t-plain-new",    // idle, not favorite, newest 600
]);
// Without activity, favorite outranks recency; equal favorite compares lastUsedAt desc.
const recencyTie = searchSessionSummaries(ties.sessions, { query: "tie" });
assert.deepEqual(recencyTie.map(r => r.session.id), [
  "t-connecting",
  "t-fav-new",
  "t-idle-fav",
  "t-active-2",
  "t-plain-new",
  "t-active-1",
]);
// Same score/activity/favorite/lastUsed: natural name then id decides.
const nameTie = snapshot(1, [
  summary("n2", { name: "item10" }),
  summary("n1", { name: "item2" }),
  summary("n0", { name: "Item2" }),
], [], []);
assert.deepEqual(searchSessionSummaries(nameTie.sessions, { query: "item" }).map(r => r.session.id), ["n0", "n1", "n2"]);

// Filters: type, tag, folder (with subtree), status, favorite.
const filterLib = snapshot(1, [
  summary("a", { name: "alpha", pluginId: "ssh", favorite: true, tagIds: ["t-blue", "t-my"], folderId: "f-ops-prod", lastUsedAt: 10 }),
  summary("b", { name: "beta", pluginId: "serial", favorite: false, tagIds: ["t-blue"], folderId: "f-ops", lastUsedAt: 20 }),
  summary("c", { name: "gamma", pluginId: "ssh", favorite: false, tagIds: [], folderId: "f-lab-a" }),
  summary("d", { name: "delta", pluginId: "ssh", favorite: true, tagIds: ["t-red"], folderId: null }),
  summary("e", { name: "epsilon", pluginId: "serial", favorite: false, tagIds: ["t-red"], folderId: "f-orphan", lastUsedAt: 30 }),
], libFolders, libTags);
const ids = (results) => results.map(r => r.session.id);

assert.deepEqual(ids(searchLibrarySessions(filterLib, { filters: { type: "SSH" } })), ["a", "d", "c"]);
assert.deepEqual(ids(searchLibrarySessions(filterLib, { query: "type:serial" })), ["e", "b"]);
assert.deepEqual(new Set(ids(searchLibrarySessions(filterLib, { filters: { type: "serial" } }))), new Set(["b", "e"]));
assert.deepEqual(new Set(ids(searchLibrarySessions(filterLib, { query: "type:ssh", filters: { type: "serial" } }))), new Set(), "distinct repeated type constraints are unsatisfiable");
assert.deepEqual(new Set(ids(searchLibrarySessions(filterLib, { filters: { tag: "blue" } }))), new Set(["a", "b"]));
assert.deepEqual(new Set(ids(searchLibrarySessions(filterLib, { query: "tag:blue" }))), new Set(["a", "b"]));
assert.deepEqual(new Set(ids(searchLibrarySessions(filterLib, { query: "tag:t-blue" }))), new Set(["a", "b"]));
assert.deepEqual(new Set(ids(searchLibrarySessions(filterLib, { query: 'tag:"my tag"' }))), new Set(["a"]));
assert.deepEqual(ids(searchLibrarySessions(filterLib, { query: "tag:blue tag:red" })), [], "repeated tag filters are AND");
assert.deepEqual(new Set(ids(searchLibrarySessions(filterLib, { filters: { tag: "red", favorite: true } }))), new Set(["d"]));
assert.deepEqual(ids(searchLibrarySessions(filterLib, { query: "tag:blue favorite:false" })), ["b"]);
assert.deepEqual(ids(searchLibrarySessions(filterLib, { query: "favorite:maybe" })), [], "unsatisfiable favorite value yields no results");

// Folder filter: exact name or subtree, folder id, substring; descendants included.
assert.deepEqual(new Set(ids(searchLibrarySessions(filterLib, { filters: { folder: "Ops" } }))), new Set(["a", "b"]), "Ops includes Prod subfolder");
assert.deepEqual(new Set(ids(searchLibrarySessions(filterLib, { query: "folder:Prod" }))), new Set(["a"]));
assert.deepEqual(new Set(ids(searchLibrarySessions(filterLib, { query: "folder:f-ops" }))), new Set(["a", "b"]));
assert.deepEqual(new Set(ids(searchLibrarySessions(filterLib, { query: "folder:lab" }))), new Set(["c"]), "substring matches Alpha Lab subtree");
assert.deepEqual(new Set(ids(searchLibrarySessions(filterLib, { filters: { folder: "Loose" } }))), new Set(["e"]), "orphan folder is still reachable from root");
assert.deepEqual(ids(searchLibrarySessions(filterLib, { query: "folder:Missing" })), []);
assert.deepEqual(new Set(ids(searchLibrarySessions(filterLib, { query: "alpha tag:blue folder:Ops" }))), new Set(["a"]), "folder + tag + keyword AND");
assert.deepEqual(ids(searchLibrarySessions(filterLib, { query: "alpha tag:red folder:Ops" })), [], "AND filters cannot be satisfied by different sessions");

// Status: derived from active counts unless an explicit runtime status map says otherwise.
const statusLib = snapshot(1, [
  summary("act", { name: "act" }),
  summary("conn", { name: "conn" }),
  summary("idle", { name: "idle" }),
  summary("bogus", { name: "bogus" }),
], [], []);
assert.equal(resolveRuntimeStatus("act", { act: 2 }), "active");
assert.equal(resolveRuntimeStatus("idle", { act: 2 }), "idle");
assert.equal(resolveRuntimeStatus("conn", { conn: 3 }, { conn: "connecting" }), "connecting");
assert.equal(resolveRuntimeStatus("x", undefined, { x: "idle" }), "idle");

const projected = projectSessionRuntime([
  { savedSessionId: "a", state: "connected" },
  { savedSessionId: "a", state: "connecting" },
  { savedSessionId: "b", state: "connecting" },
  { savedSessionId: "c", state: "disconnected", offlineOpened: true },
  { savedSessionId: "a", state: "disconnected", restored: true },
  { savedSessionId: "d", state: "connected", restored: true },
]);
assert.deepEqual(projected.activeBySavedId, { a: 2, b: 1, c: 1 }, "restored placeholders are not active instances; offline-opened workbenches are");
assert.deepEqual(projected.statusBySavedId, { a: "active", b: "connecting", c: "active" }, "active beats connecting for the same asset");

// Regression: disconnected/zombie tabs are not active instances; explicit idle
// status stays consistent with the shared lifecycle definition.
const zombieProjection = projectSessionRuntime([
  { savedSessionId: "zombie", state: "disconnected" },
  { savedSessionId: "zombie", state: "disconnected" },
  { savedSessionId: "live", state: "connecting" },
  { savedSessionId: "live", state: "connected" },
  { savedSessionId: "live", state: "disconnecting" },
  { savedSessionId: "offline", state: "disconnected", offlineOpened: true },
  { savedSessionId: "restored", state: "connected", restored: true },
]);
assert.deepEqual(zombieProjection.activeBySavedId, { live: 3, offline: 1 }, "only live/offlineOpened tabs count as active instances");
assert.equal(zombieProjection.statusBySavedId.zombie, "idle");
assert.equal(zombieProjection.statusBySavedId.live, "active");
assert.equal(zombieProjection.statusBySavedId.offline, "active");
assert.equal("restored" in zombieProjection.statusBySavedId, false, "restored placeholders are not instances");
assert.equal(resolveRuntimeStatus("zombie", zombieProjection.activeBySavedId, zombieProjection.statusBySavedId), "idle");
assert.deepEqual(
  searchSessionSummaries(
    [summary("zombie"), summary("live"), summary("offline"), summary("restored")],
    { filters: { status: "active" }, ...zombieProjection },
  ).map(r => r.session.id),
  ["live", "offline"],
  "disconnected tabs never satisfy the active status filter",
);
// Status precedence is order-independent: connecting first then connected is active.
assert.equal(
  projectSessionRuntime([
    { savedSessionId: "x", state: "connecting" },
    { savedSessionId: "x", state: "connected" },
  ]).statusBySavedId.x,
  "active",
);
assert.equal(
  projectSessionRuntime([
    { savedSessionId: "x", state: "connected" },
    { savedSessionId: "x", state: "disconnected" },
  ]).statusBySavedId.x,
  "active",
);
// Runtime projection memo key ignores non-lifecycle fields (session-stats ticks).
const statsTab = (stats, state = "connected") => ({ savedSessionId: "a", state, stats, name: "n", id: "runtime" });
assert.equal(
  sessionRuntimeProjectionKey([{ savedSessionId: "a", state: "connected", stats: { rxBytes: 1 } }]),
  sessionRuntimeProjectionKey([{ savedSessionId: "a", state: "connected", stats: { rxBytes: 999 } }]),
  "stats-only changes must keep the runtime projection key stable",
);
assert.notEqual(
  sessionRuntimeProjectionKey([statsTab({}, "disconnected")]),
  sessionRuntimeProjectionKey([statsTab({}, "connected")]),
  "lifecycle changes must invalidate the runtime projection key",
);
assert.notEqual(
  sessionRuntimeProjectionKey([{ savedSessionId: "a", state: "connected" }]),
  sessionRuntimeProjectionKey([{ savedSessionId: "b", state: "connected" }]),
);
assert.notEqual(
  sessionRuntimeProjectionKey([{ savedSessionId: "a", state: "disconnected", offlineOpened: true }]),
  sessionRuntimeProjectionKey([{ savedSessionId: "a", state: "disconnected" }]),
);

// Snapshot index is cached per snapshot object and shared with folder structure/query.
const cachedIndex = getLibrarySnapshotIndex(filterLib);
assert.strictEqual(getLibrarySnapshotIndex(filterLib), cachedIndex, "same snapshot object reuses one index");
assert.strictEqual(buildFolderStructure(filterLib), cachedIndex.structure, "buildFolderStructure reuses the index");
assert.deepEqual(cachedIndex.sessionIdsByTagId.get("t-blue"), ["a", "b"]);
assert.deepEqual(cachedIndex.sessionIdsByPluginId.get("serial"), ["b", "e"]);
assert.deepEqual(cachedIndex.untaggedSessionIds, ["c"]);
for (const query of [
  { query: "alpha" },
  { filters: { tag: "red" } },
  { query: "tag:blue folder:Ops" },
  { filters: { status: "active" }, activeBySavedId: { a: 1 }, statusBySavedId: { a: "active" } },
  { query: "favorite:true type:ssh" },
]) {
  assert.deepEqual(
    searchLibrarySessions(filterLib, query).map(result => [result.session.id, result.score]),
    searchSessionSummaries(filterLib.sessions, query, { tags: filterLib.tags, folders: filterLib.folders })
      .map(result => [result.session.id, result.score]),
    `indexed search parity for ${JSON.stringify(query)}`,
  );
}
assert.deepEqual(
  queryLibraryRows(filterLib, { query: "alpha", viewMode: "flat" }).rows.map(row => row.summary.id),
  ["a"],
);

const activeMap = { act: 1, conn: 2 };
const statusMap = { conn: "connecting" };
assert.deepEqual(ids(searchSessionSummaries(statusLib.sessions, { filters: { status: "active" }, activeBySavedId: activeMap, statusBySavedId: statusMap })), ["act"]);
assert.deepEqual(ids(searchSessionSummaries(statusLib.sessions, { filters: { status: "connecting" }, activeBySavedId: activeMap, statusBySavedId: statusMap })), ["conn"]);
assert.deepEqual(new Set(ids(searchSessionSummaries(statusLib.sessions, { filters: { status: "idle" }, activeBySavedId: activeMap, statusBySavedId: statusMap }))), new Set(["idle", "bogus"]));
assert.deepEqual(ids(searchSessionSummaries(statusLib.sessions, { query: "status:active" })), [], "without runtime projection nothing is active");
assert.deepEqual(ids(searchSessionSummaries(statusLib.sessions, { query: "status:connected" })), [], "unknown status value yields no results");

// No query: all sessions, sorted by ranking tie-breakers (all score 0):
// favorites first (a then d by lastUsedAt), then non-favorites by lastUsedAt desc.
const allSorted = searchLibrarySessions(filterLib, {});
assert.equal(allSorted.length, 5);
assert.deepEqual(allSorted.map(r => r.session.name), ["alpha", "delta", "epsilon", "beta", "gamma"]);

// Dedupe repeated session ids; malformed rows are skipped; queryLibrarySessionIds mirrors ranking.
const duped = snapshot(1, [summary("x", { name: "x" }), summary("x", { name: "x-dup" }), summary("y", { name: "x2" })], [], []);
assert.deepEqual(queryLibrarySessionIds(duped, { query: "x" }), ["x", "y"]);
assert.deepEqual(searchLibrarySessions(duped, { query: "x-dup" }), []);

/* -------------------------------------------------------------------------- */
/* 5. queryLibraryRows integration with projection                             */
/* -------------------------------------------------------------------------- */
const rowsLib = snapshot(1, [
  summary("r1", { name: "alpha", pluginId: "ssh", favorite: true, tagIds: ["t-blue"], folderId: "f-ops-prod" }),
  summary("r2", { name: "beta", pluginId: "serial", favorite: false, tagIds: ["t-red"], folderId: "f-ops" }),
  summary("r3", { name: "gamma", pluginId: "ssh", favorite: false, tagIds: [], folderId: "f-lab" }),
  summary("r4", { name: "alphabet", pluginId: "ssh", favorite: false, tagIds: ["t-red"], folderId: null }),
], libFolders, libTags);

// Browsing (no query/filter): expanded folder ids are honored; results stay empty.
const browse = queryLibraryRows(rowsLib, { expandedFolderIds: ["f-ops"], viewMode: "folders" });
assert.equal(browse.filtering, false);
assert.deepEqual(browse.results, []);
assert.deepEqual(browse.rows.map(r => r.type === "folder" ? `F:${r.folder.id}:${r.depth}:${r.expanded}` : r.type === "session" ? `S:${r.summary.id}:${r.depth}` : `G:${r.key}`), [
  "F:f-lab:0:false",
  "F:f-orphan:0:false",
  "F:f-ops:0:true",
  "F:f-ops-prod:1:false",
  "S:r2:1",
  "S:r4:0",
]);

// Filtering in folders view auto-expands ancestors so matches inside collapsed
// folders are visible; non-matching folders/sessions are pruned.
const filtered = queryLibraryRows(rowsLib, { query: "alpha", viewMode: "folders" });
assert.equal(filtered.filtering, true);
assert.deepEqual(filtered.results.map(r => r.session.id), ["r1", "r4"]);
assert.deepEqual(filtered.rows.map(r => r.type === "folder" ? `F:${r.folder.id}:${r.expanded}:${r.childCount}:${r.assetCount}` : r.type === "session" ? `S:${r.summary.id}` : `G:${r.key}`), [
  "F:f-ops:true:1:1",
  "F:f-ops-prod:true:1:1",
  "S:r1",
  "S:r4",
]);

const filteredFlat = queryLibraryRows(rowsLib, { query: "alpha", viewMode: "flat" });
assert.deepEqual(filteredFlat.rows.filter(r => r.type === "session").map(r => r.summary.id), ["r1", "r4"]);

const filteredProto = queryLibraryRows(rowsLib, { filters: { tag: "red" }, viewMode: "protocol" });
assert.deepEqual(filteredProto.rows.map(r => r.type === "group" ? `G:${r.groupKey}:${r.sessionCount}` : r.type === "session" ? `S:${r.summary.id}` : ""), [
  "G:protocol:serial:1",
  "S:r2",
  "G:protocol:ssh:1",
  "S:r4",
]);

const filteredTag = queryLibraryRows(rowsLib, { query: "alpha", viewMode: "tag" });
assert.deepEqual(filteredTag.rows.map(r => r.type === "group" ? `G:${r.groupKey}:${r.sessionCount}:${r.expanded}` : r.type === "session" ? `S:${r.summary.id}` : ""), [
  "G:tag:t-blue:1:true",
  "S:r1",
  "G:tag:t-red:1:true",
  "S:r4",
]);

// Empty result set: filtering true, rows empty, visible ids empty.
const none = queryLibraryRows(rowsLib, { query: "no-such-session" });
assert.equal(none.filtering, true);
assert.deepEqual(none.rows, []);
assert.deepEqual(none.visibleSessionIds, []);
// Unsatisfiable value behaves like an empty filter.
const impossible = queryLibraryRows(rowsLib, { query: "status:nope", viewMode: "flat" });
assert.equal(impossible.filtering, true);
assert.deepEqual(impossible.rows, []);
// Filter that matches everything still triggers filtering/force-expansion.
const favs = queryLibraryRows(rowsLib, { filters: { favorite: true }, viewMode: "folders" });
assert.equal(favs.filtering, true);
assert.deepEqual(favs.rows.filter(r => r.type === "session").map(r => r.summary.id), ["r1"]);

/* -------------------------------------------------------------------------- */
/* 6. Service wrapper: command names, arg keys, statelessness                   */
/* -------------------------------------------------------------------------- */
{
  const calls = [];
  const fakeInvoke = async (command, args) => {
    calls.push({ command, args });
    return { ok: true };
  };
  const service = createSessionLibraryService(fakeInvoke);
  await service.snapshot();
  await service.get("s1");
  await service.create({ name: null, pluginId: "ssh", endpoint: "h", params: { a: 1 }, transferEnabled: false, sendBarEnabled: true });
  await service.updateConfig({ savedSessionId: "s1", expectedRevision: 3, name: "n", pluginId: "ssh", endpoint: "h", params: {}, transferEnabled: false, sendBarEnabled: false });
  await service.rename("s1", "New");
  await service.remove("s1");
  await service.setFavorite("s1", true);
  await service.move("s1", "f1");
  await service.move("s1", null);
  await service.setTags("s1", ["a", "b"]);
  await service.duplicate("s1");
  await service.duplicate("s1", "Copy");
  await service.batchUpdate(["s1"], { favorite: true });
  await service.batchUpdate(["s1"], { folderId: null }, { s1: 2 });
  await service.batchDelete(["s1", "s2"]);
  await service.createFolder("Ops", "p1");
  await service.createFolder("Root", null);
  await service.renameFolder("f1", "Ops2");
  await service.moveFolder("f1", null);
  await service.deleteFolder("f1", true);
  await service.createTag("prod");
  await service.renameTag("t1", "production");
  await service.deleteTag("t1");
  await service.markUsed("s1");
  await service.batchConnectPlan(["s1", "s2"]);
  await service.listTemplates();
  await service.getTemplate("tpl1");
  await service.saveTemplateFromSession("s1", "Template");
  await service.deleteTemplate("tpl1");
  await service.exportLibrary({ kind: "all" });
  await service.importPreview();
  await service.importRepreview("digest");
  await service.importApply("digest", [{ index: 0, action: "create" }]);
  await service.getDefinition("s1");
  await service.bindInstance("s1", "s2");
  await service.snapshot(); // stateless: each call invokes again

  const byCommand = (name) => calls.filter(call => call.command === name);
  assert.equal(calls.length, 36);
  assert.equal(calls[calls.length - 1].command, "session_library_snapshot");
  assert.equal(byCommand("session_library_snapshot").length, 2);
  assert.deepEqual(byCommand("session_library_get")[0].args, { savedSessionId: "s1" });
  assert.equal(byCommand("session_library_create")[0].args.request.pluginId, "ssh");
  assert.equal(byCommand("session_library_update_config")[0].args.request.expectedRevision, 3);
  assert.deepEqual(byCommand("session_library_rename")[0].args, { savedSessionId: "s1", newName: "New" });
  assert.deepEqual(byCommand("session_library_delete")[0].args, { savedSessionId: "s1" });
  assert.deepEqual(byCommand("session_library_set_favorite")[0].args, { savedSessionId: "s1", favorite: true });
  assert.deepEqual(byCommand("session_library_move").map(c => c.args), [{ savedSessionId: "s1", folderId: "f1" }, { savedSessionId: "s1", folderId: null }]);
  assert.deepEqual(byCommand("session_library_set_tags")[0].args, { savedSessionId: "s1", tagNames: ["a", "b"] });
  assert.deepEqual(byCommand("session_library_duplicate").map(c => c.args), [{ savedSessionId: "s1", name: null }, { savedSessionId: "s1", name: "Copy" }]);
  assert.deepEqual(byCommand("session_library_batch_update").map(c => c.args), [
    { ids: ["s1"], patch: { favorite: true } },
    { ids: ["s1"], patch: { folderId: null }, expectedRevisions: { s1: 2 } },
  ]);
  assert.deepEqual(byCommand("session_library_batch_delete")[0].args, { ids: ["s1", "s2"] });
  assert.deepEqual(byCommand("session_library_create_folder").map(c => c.args), [{ name: "Ops", parentId: "p1" }, { name: "Root", parentId: null }]);
  assert.deepEqual(byCommand("session_library_rename_folder")[0].args, { folderId: "f1", name: "Ops2" });
  assert.deepEqual(byCommand("session_library_move_folder")[0].args, { folderId: "f1", parentId: null });
  assert.deepEqual(byCommand("session_library_delete_folder")[0].args, { folderId: "f1", recursive: true });
  assert.deepEqual(byCommand("session_library_create_tag")[0].args, { name: "prod" });
  assert.deepEqual(byCommand("session_library_rename_tag")[0].args, { tagId: "t1", name: "production" });
  assert.deepEqual(byCommand("session_library_delete_tag")[0].args, { tagId: "t1" });
  assert.deepEqual(byCommand("session_library_mark_used")[0].args, { savedSessionId: "s1" });
  assert.deepEqual(byCommand("session_library_batch_connect_plan")[0].args, { ids: ["s1", "s2"] });
  assert.equal(byCommand("session_library_templates_list")[0].args, undefined);
  assert.deepEqual(byCommand("session_library_template_get")[0].args, { templateId: "tpl1" });
  assert.deepEqual(byCommand("session_library_template_save_from_session")[0].args, { savedSessionId: "s1", name: "Template" });
  assert.deepEqual(byCommand("session_library_template_delete")[0].args, { templateId: "tpl1" });
  assert.deepEqual(byCommand("session_library_export")[0].args, { scope: { kind: "all" } });
  assert.equal(byCommand("session_library_import_preview")[0].args, undefined);
  assert.deepEqual(byCommand("session_library_import_repreview")[0].args, { expectedDigest: "digest" });
  assert.deepEqual(byCommand("session_library_import_apply")[0].args, { expectedDigest: "digest", decisions: [{ index: 0, action: "create" }] });
  assert.deepEqual(byCommand("session_definition_get")[0].args, { sessionId: "s1" });
  assert.deepEqual(byCommand("session_library_bind_instance")[0].args, { sessionId: "s1", savedSessionId: "s2" });

  // Every documented command is reachable through the wrapper table.
  const expectedCommands = [
    "session_library_snapshot", "session_library_get", "session_library_create",
    "session_library_update_config", "session_library_rename", "session_library_delete",
    "session_library_set_favorite", "session_library_move", "session_library_set_tags",
    "session_library_duplicate", "session_library_batch_update", "session_library_batch_delete",
    "session_library_create_folder", "session_library_rename_folder", "session_library_move_folder",
    "session_library_delete_folder", "session_library_create_tag", "session_library_rename_tag",
    "session_library_delete_tag", "session_library_mark_used", "session_library_batch_connect_plan",
    "session_library_templates_list", "session_library_template_get",
    "session_library_template_save_from_session", "session_library_template_delete",
    "session_library_export", "session_library_reset", "session_library_import_preview", "session_library_import_repreview", "session_library_import_apply",
    "session_definition_get", "session_library_bind_instance",
  ];
  assert.deepEqual(Object.values(SESSION_LIBRARY_COMMANDS).sort(), expectedCommands.sort());

  // A rejecting invoke propagates to the caller unchanged (service adds no error state).
  const failure = new Error("denied");
  const failing = createSessionLibraryService(async () => { throw failure; });
  await assert.rejects(() => failing.snapshot(), failure);
}

/* -------------------------------------------------------------------------- */
/* 7. session-views: connection groups and ref resolution                       */
/* -------------------------------------------------------------------------- */
{
  let seq = 0;
  const nextViewId = () => `v${++seq}`;
  let groupSeq = 0;
  const nextGroupId = () => `g${++groupSeq}`;

  // Same saved config opened twice => two independent instances with distinct groupIds.
  const instA = createRootViewInstance({ savedSessionId: "ssh-a", generateGroupId: nextGroupId, generateViewId: nextViewId });
  const instB = createRootViewInstance({ savedSessionId: "ssh-a", generateGroupId: nextGroupId, generateViewId: nextViewId });
  assert.equal(instA.ref.savedSessionId, "ssh-a");
  assert.equal(instB.ref.savedSessionId, "ssh-a");
  assert.notEqual(instA.ref.groupId, instB.ref.groupId, "two independent instances of the same asset get different groupIds");
  assert.equal(instA.ref.channelIndex, null);
  assert.equal(instB.ref.channelIndex, null);
  assert.equal(instA.sessionId, null);

  // Channels inside one SSH instance share the root's groupId; view ids stay distinct.
  const used = [instA.ref.channelIndex];
  const channel0 = createChannelViewInstance({ groupRef: instA.ref, channelIndex: allocateChannelIndex(used), generateViewId: nextViewId, sessionId: "sess-ch0" });
  used.push(channel0.ref.channelIndex);
  const channel1 = createChannelViewInstance({ groupRef: instA.ref, channelIndex: allocateChannelIndex(used), generateViewId: nextViewId });
  assert.equal(channel0.ref.groupId, instA.ref.groupId);
  assert.equal(channel1.ref.groupId, instA.ref.groupId);
  assert.equal(channel0.ref.savedSessionId, "ssh-a");
  assert.deepEqual([channel0.ref.channelIndex, channel1.ref.channelIndex], [0, 1]);
  assert.equal(allocateChannelIndex([null, undefined, 0, 2]), 3, "monotonic: never reuses a closed channel index");
  assert.equal(allocateChannelIndex([]), 0);

  // A channel in independent instance B keeps B's groupId, never A's.
  const channelB = createChannelViewInstance({ groupRef: instB.ref, channelIndex: 0, generateViewId: nextViewId });
  assert.equal(channelB.ref.groupId, instB.ref.groupId);
  assert.notEqual(channelB.ref.groupId, channel0.ref.groupId);

  // Ref identity helpers.
  assert.equal(areConnectionRefsEqual(channel0.ref, { savedSessionId: "ssh-a", groupId: groupSeq === 2 ? "g1" : "g1", channelIndex: 0 }), true);
  assert.equal(areConnectionRefsEqual(instA.ref, instB.ref), false);
  assert.equal(areConnectionRefsEqual(channel0.ref, channel1.ref), false);
  assert.notEqual(connectionRefKey(instA.ref), connectionRefKey(instB.ref));
  assert.notEqual(connectionRefKey(channel0.ref), connectionRefKey(channel1.ref));
  assert.equal(new Set([connectionRefKey(instA.ref), connectionRefKey(channel0.ref), connectionRefKey(channel1.ref)]).size, 3);
  assert.equal(connectionRefKey({ savedSessionId: "a:b", groupId: "c", channelIndex: null }) !== connectionRefKey({ savedSessionId: "a", groupId: "b:c", channelIndex: null }), true, "key is collision-safe");

  assert.equal(isValidConnectionRef(instA.ref), true);
  assert.equal(isValidConnectionRef({ ...instA.ref, channelIndex: 0 }), true);
  for (const bad of [
    null, "x", {}, { savedSessionId: "", groupId: "g", channelIndex: null },
    { savedSessionId: "s", groupId: "", channelIndex: null },
    { savedSessionId: "s", groupId: "g", channelIndex: -1 },
    { savedSessionId: "s", groupId: "g", channelIndex: 1.5 },
    { savedSessionId: "s", groupId: "g", channelIndex: "0" },
    { savedSessionId: "s", groupId: "g", channelIndex: Number.NaN },
  ]) {
    assert.equal(isValidConnectionRef(bad), false, `invalid ref rejected: ${JSON.stringify(bad)}`);
    assert.equal(normalizeConnectionRef(bad), null);
  }
  const normalized = normalizeConnectionRef({ savedSessionId: "s", groupId: "g", channelIndex: 2, extra: "ignored" });
  assert.deepEqual(normalized, { savedSessionId: "s", groupId: "g", channelIndex: 2 });
  assert.deepEqual(Object.keys(normalized), ["savedSessionId", "groupId", "channelIndex"]);

  // Resolver over a Map or record: saved views resolve; temporary (ref null) views resolve to null.
  const tempView = { viewId: "temp", ref: null, sessionId: "tmp-session" };
  const registry = new Map([
    ["v-root", { viewId: "v-root", ref: instA.ref, sessionId: "sess-root" }],
    ["v-ch0", { viewId: "v-ch0", ref: channel0.ref, sessionId: "sess-ch0" }],
    ["temp", tempView],
  ]);
  const resolver = createViewRefResolver(registry);
  assert.deepEqual(resolver("v-root"), instA.ref);
  assert.deepEqual(resolver("v-ch0"), channel0.ref);
  assert.equal(resolver("temp"), null);
  assert.equal(resolver("missing"), null);
  assert.equal(resolver("constructor"), null, "prototype keys never resolve");
  const recordResolver = createViewRefResolver({
    "v-root": { viewId: "v-root", ref: instA.ref, sessionId: null },
    temp: tempView,
  });
  assert.deepEqual(recordResolver("v-root"), instA.ref);
  assert.equal(recordResolver("temp"), null);
  assert.equal(recordResolver("toString"), null);

  // groupConnectionRefs: groups by groupId in first-encounter order; root then channels ascending.
  const groups = groupConnectionRefs([channel1.ref, channelB.ref, instB.ref, channel0.ref, instA.ref, channel0.ref]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].groupId, instA.ref.groupId);
  assert.deepEqual(groups[0].channelRefs.map(r => r.channelIndex), [0, 1]);
  assert.equal(groups[0].rootRef, instA.ref);
  assert.deepEqual(groups[0].refs.map(r => r.channelIndex), [null, 0, 1]);
  assert.equal(groups[1].groupId, instB.ref.groupId);
  assert.deepEqual(groups[1].channelRefs.map(r => r.channelIndex), [0]);
  assert.equal(groups[1].rootRef, instB.ref);
  // Channel-only group: rootRef stays null but channels are grouped.
  const channelOnly = groupConnectionRefs([channel1.ref, channel0.ref]);
  assert.equal(channelOnly.length, 1);
  assert.equal(channelOnly[0].rootRef, null);
  assert.deepEqual(channelOnly[0].refs.map(r => r.channelIndex), [0, 1]);

  // createRootConnectionRef / createChannelConnectionRef validation.
  assert.throws(() => createRootConnectionRef("", () => "g"), TypeError);
  assert.throws(() => createRootConnectionRef("s", () => ""), TypeError);
  assert.throws(() => createChannelConnectionRef(instA.ref, -1), RangeError);
  assert.throws(() => createChannelConnectionRef(instA.ref, 1.2), RangeError);
  assert.deepEqual(createChannelConnectionRef(instA.ref, 4), { savedSessionId: "ssh-a", groupId: instA.ref.groupId, channelIndex: 4 });
}

/* -------------------------------------------------------------------------- */
/* 8. Scoped selection model                                                    */
/* -------------------------------------------------------------------------- */
{
  const selected = new Set(["a", "b", "c"]);
  const pruned = pruneLibrarySelection(selected, ["b", "c", "d"]);
  assert.deepEqual([...pruned], ["b", "c"]);
  assert.deepEqual([...selected], ["a", "b", "c"], "prune never mutates the input selection");
  assert.strictEqual(pruneLibrarySelection(selected, ["a", "b", "c", "d"]), selected, "unchanged intersection keeps identity");
  assert.deepEqual([...pruneLibrarySelection(selected, [])], [], "empty query result clears selection");

  const full = summarizeLibrarySelection(new Set(["a", "b", "c"]), ["a", "b", "c", "d"], ["a", "d"]);
  assert.deepEqual(full.effectiveIds, ["a", "b", "c"]);
  assert.deepEqual(full.hiddenIds, ["b", "c"], "selected assets hidden by collapse remain in effective selection");
  assert.equal(full.hiddenCount, 2);
  assert.equal(full.allRenderedSelected, false);
  assert.equal(full.canSelectAllRendered, true);

  const allRendered = summarizeLibrarySelection(new Set(["a", "b", "c"]), ["a", "b", "c", "d"], ["a", "b", "c"]);
  assert.equal(allRendered.allRenderedSelected, true);
  assert.equal(allRendered.hiddenCount, 0);
  // Same count, different set: select-all comparison must be by set, not size.
  const sameCountDifferentSet = summarizeLibrarySelection(new Set(["a", "b", "x"]), ["a", "b", "x", "c"], ["a", "b", "c"]);
  assert.equal(sameCountDifferentSet.effectiveIds.length, 3);
  assert.equal(sameCountDifferentSet.allRenderedSelected, false, "count equality must not imply all rendered selected");
  // Selection outside the filter result is never effective.
  const outOfScope = summarizeLibrarySelection(new Set(["a", "x"]), ["a", "b"], ["a", "b"]);
  assert.deepEqual(outOfScope.effectiveIds, ["a"]);
  assert.deepEqual(outOfScope.hiddenIds, []);
  assert.equal(outOfScope.hiddenCount, 0);
  assert.equal(outOfScope.allRenderedSelected, false);
  assert.deepEqual([...pruneLibrarySelection(new Set(["a", "x"]), ["a", "b"])], ["a"]);

  const empty = summarizeLibrarySelection(new Set(["a"]), ["a"], []);
  assert.equal(empty.canSelectAllRendered, false);
  assert.equal(empty.allRenderedSelected, false);
  assert.equal(empty.hiddenCount, 1, "selected item inside a collapsed/empty rendering is hidden");

  assert.equal(areLibrarySelectionsEqual(["a", "b"], new Set(["b", "a"])), true);
  assert.equal(areLibrarySelectionsEqual(["a", "b"], ["a", "b", "c"]), false);
  assert.equal(areLibrarySelectionsEqual(["a", "b"], ["a", "x"]), false);
  assert.equal(areLibrarySelectionsEqual([], []), true);
}

/* -------------------------------------------------------------------------- */
/* 9. Batch tag tri-state + single patch                                        */
/* -------------------------------------------------------------------------- */
{
  const assets = ["a", "b", "c"];
  const names = { a: ["red", "blue"], b: ["red"], c: [] };
  const states = computeLibraryTagStates(assets, names);
  assert.deepEqual(states, { red: "some", blue: "some" });
  assert.deepEqual(computeLibraryTagStates(["a", "b"], { a: ["Red "], b: ["red"] }), { Red: "all" });
  assert.deepEqual(computeLibraryTagStates(["a"], { a: ["x", "x", "X"] }), { x: "all" });
  assert.deepEqual(computeLibraryTagStates([], {}), {});

  const patch = computeLibraryTagPatch(assets, names, { red: "none", blue: "all", green: "none" });
  assert.deepEqual(patch, { addTags: ["blue"], removeTags: ["red"] }, "mixed tag removal and add-to-all produce one disjoint patch");
  assert.equal("green" in patch, false, "removing a tag nobody has is a no-op");
  assert.deepEqual(computeLibraryTagPatch(assets, names, { red: "some", blue: "some" }), {}, "untouched mixed tags stay unchanged");
  assert.deepEqual(computeLibraryTagPatch(assets, names, { red: "all", blue: "all" }), { addTags: ["red", "blue"] });
  assert.deepEqual(computeLibraryTagPatch(["a", "b"], { a: ["red"], b: ["red"] }, { red: "none" }), { removeTags: ["red"] });
  assert.deepEqual(computeLibraryTagPatch(assets, names, { "  new   tag ": "all" }), { addTags: ["new tag"] });
  assert.deepEqual(computeLibraryTagPatch([], names, { red: "none" }), {});
  // Adding a tag missing from one selected asset emits only addTags.
  const conflicting = computeLibraryTagPatch(["a", "b"], { a: ["red"], b: [] }, { red: "all" });
  assert.deepEqual(conflicting, { addTags: ["red"] });
  assert.deepEqual(Object.keys(conflicting).sort(), ["addTags"]);

  const single = buildLibraryTagEditResult(["a"], { a: ["red", "blue"] }, { red: "none", blue: "some", newTag: "all" });
  assert.deepEqual(single.patch, { addTags: ["newTag"], removeTags: ["red"] });
  assert.deepEqual(single.tagNamesByAsset, { a: ["blue", "newTag"] });
  const unchanged = buildLibraryTagEditResult(["a"], { a: ["red"] }, { red: "some" });
  assert.deepEqual(unchanged.patch, {});
  assert.deepEqual(unchanged.tagNamesByAsset, {});
  const multi = buildLibraryTagEditResult(assets, names, states);
  assert.deepEqual(multi.patch, {}, "all initial states applied unchanged are a no-op");
  assert.deepEqual(multi.tagNamesByAsset, {});
  const mixedClear = buildLibraryTagEditResult(assets, names, { ...states, red: "none" });
  assert.deepEqual(mixedClear.patch, { removeTags: ["red"] });
  assert.equal(mixedClear.patch.addTags, undefined);
}

/* -------------------------------------------------------------------------- */
/* 10. Virtual window math                                                      */
/* -------------------------------------------------------------------------- */
{
  const window = computeVirtualWindow(10_000, 70, 350_000, 350, 4);
  assert.deepEqual(window, { start: 4996, end: 5009 });
  assert.ok(window.end - window.start < 20, "10k results render a bounded window");
  assert.deepEqual(computeVirtualWindow(10_000, 70, 0, 350, 4), { start: 0, end: 9 });
  assert.deepEqual(computeVirtualWindow(10_000, 70, 999_999_999, 350, 4), { start: 9991, end: 10_000 });
  assert.deepEqual(computeVirtualWindow(0, 70, 0, 350, 4), { start: 0, end: 0 });
  assert.deepEqual(computeVirtualWindow(3, 70, -50, 350, 0), { start: 0, end: 3 });
  assert.deepEqual(computeVirtualWindow(Number.NaN, 70, 0, 350, 4), { start: 0, end: 0 });
  assert.deepEqual(computeVirtualWindow(5, 0, 0, 350, 4), { start: 0, end: 0 });
  assert.deepEqual(computeVirtualWindow(3, 70, 50, 350, 0), { start: 0, end: 3 });
}

console.log("session-library: reducer, query, index, selection, batch-tag and view-group invariants passed");

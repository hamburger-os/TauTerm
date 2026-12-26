/**
 * Thin Tauri IPC wrapper for the Session Library commands.
 *
 * This module owns no state and performs no caching: SessionLibraryContext (or
 * tests) drives sequencing and calls these functions. All argument keys are the
 * camelCase names agreed with the Rust command layer. The default exports bind
 * to `@tauri-apps/api/core`'s `invoke`; `createSessionLibraryService` accepts an
 * injected invoker so tests and future transports can substitute it.
 */
import { invoke } from "@tauri-apps/api/core";
import type {
  BatchConnectPlan,
  BatchDeleteResult,
  BatchUpdatePatch,
  DeleteFolderResult,
  DeleteSessionResult,
  DeleteTagResult,
  ExportResult,
  ExportScope,
  Folder,
  ImportApplyDecision,
  ImportApplyResult,
  ImportPreview,
  LibrarySnapshot,
  LibraryResetResult,
  SessionDefinitionState,
  SessionDetail,
  SessionDraft,
  SessionSummary,
  SessionUpdateDraft,
  Tag,
  TemplateDeleteResult,
  TemplateRecord,
} from "../core/session-library.ts";

/** Minimal shape of Tauri's `invoke` (kept structural so tests can inject a fake). */
export type SessionLibraryInvoke = <T>(
  command: string,
  args?: Record<string, unknown>,
) => Promise<T>;

export interface SessionLibraryService {
  snapshot(): Promise<LibrarySnapshot>;
  get(savedSessionId: string): Promise<SessionDetail>;
  create(request: SessionDraft): Promise<SessionDetail>;
  updateConfig(request: SessionUpdateDraft): Promise<SessionDetail>;
  rename(savedSessionId: string, newName: string): Promise<SessionSummary>;
  remove(savedSessionId: string): Promise<DeleteSessionResult>;
  setFavorite(savedSessionId: string, favorite: boolean): Promise<SessionSummary>;
  move(savedSessionId: string, folderId: string | null): Promise<SessionSummary>;
  setTags(savedSessionId: string, tagNames: string[]): Promise<SessionSummary>;
  duplicate(savedSessionId: string, name?: string | null): Promise<SessionDetail>;
  batchUpdate(
    ids: string[],
    patch: BatchUpdatePatch,
    expectedRevisions?: Record<string, number>,
  ): Promise<SessionSummary[]>;
  batchDelete(ids: string[]): Promise<BatchDeleteResult>;
  createFolder(name: string, parentId?: string | null): Promise<Folder>;
  renameFolder(folderId: string, name: string): Promise<Folder>;
  moveFolder(folderId: string, parentId: string | null): Promise<Folder>;
  deleteFolder(folderId: string, recursive: boolean): Promise<DeleteFolderResult>;
  createTag(name: string): Promise<Tag>;
  renameTag(tagId: string, name: string): Promise<Tag>;
  deleteTag(tagId: string): Promise<DeleteTagResult>;
  markUsed(savedSessionId: string): Promise<SessionSummary>;
  batchConnectPlan(ids: string[]): Promise<BatchConnectPlan>;
  listTemplates(): Promise<TemplateRecord[]>;
  getTemplate(templateId: string): Promise<TemplateRecord>;
  saveTemplateFromSession(savedSessionId: string, name: string): Promise<TemplateRecord>;
  deleteTemplate(templateId: string): Promise<TemplateDeleteResult>;
  exportLibrary(scope: ExportScope): Promise<ExportResult | null>;
  /** Explicit, confirmed reset: the backend backs up the current database before clearing it. */
  resetLibrary(): Promise<LibraryResetResult>;
  importPreview(): Promise<ImportPreview | null>;
  importRepreview(expectedDigest: string): Promise<ImportPreview>;
  importApply(
    expectedDigest: string,
    decisions: ImportApplyDecision[],
  ): Promise<ImportApplyResult>;
  getDefinition(sessionId: string): Promise<SessionDefinitionState>;
  /** Attach an existing temporary runtime instance to a saved asset without reconnecting. */
  bindInstance(sessionId: string, savedSessionId: string): Promise<SessionDefinitionState>;
}

export const SESSION_LIBRARY_COMMANDS = {
  snapshot: "session_library_snapshot",
  get: "session_library_get",
  create: "session_library_create",
  updateConfig: "session_library_update_config",
  rename: "session_library_rename",
  remove: "session_library_delete",
  setFavorite: "session_library_set_favorite",
  move: "session_library_move",
  setTags: "session_library_set_tags",
  duplicate: "session_library_duplicate",
  batchUpdate: "session_library_batch_update",
  batchDelete: "session_library_batch_delete",
  createFolder: "session_library_create_folder",
  renameFolder: "session_library_rename_folder",
  moveFolder: "session_library_move_folder",
  deleteFolder: "session_library_delete_folder",
  createTag: "session_library_create_tag",
  renameTag: "session_library_rename_tag",
  deleteTag: "session_library_delete_tag",
  markUsed: "session_library_mark_used",
  batchConnectPlan: "session_library_batch_connect_plan",
  listTemplates: "session_library_templates_list",
  getTemplate: "session_library_template_get",
  saveTemplateFromSession: "session_library_template_save_from_session",
  deleteTemplate: "session_library_template_delete",
  exportLibrary: "session_library_export",
  resetLibrary: "session_library_reset",
  importPreview: "session_library_import_preview",
  importRepreview: "session_library_import_repreview",
  importApply: "session_library_import_apply",
  getDefinition: "session_definition_get",
  bindInstance: "session_library_bind_instance",
} as const;

/**
 * Whether a definition/config write lost its optimistic revision CAS.
 *
 * Plugin workbenches (TRDP workspace, Modbus watch/server) treat this stable code specially:
 * autosave stops, the local draft stays visible and the user must explicitly reload the
 * Session Library definition instead of silently overwriting the other commit.
 */
export function isSessionLibraryConflict(error: unknown): boolean {
  return Boolean(
    error
      && typeof error === "object"
      && (error as { code?: unknown }).code === "session_library_conflict",
  );
}

export function createSessionLibraryService(
  invokeFn: SessionLibraryInvoke = invoke as SessionLibraryInvoke,
): SessionLibraryService {
  const call = <T>(command: string, args?: Record<string, unknown>): Promise<T> =>
    args === undefined ? invokeFn<T>(command) : invokeFn<T>(command, args);

  return {
    snapshot: () => call<LibrarySnapshot>(SESSION_LIBRARY_COMMANDS.snapshot),
    get: savedSessionId =>
      call<SessionDetail>(SESSION_LIBRARY_COMMANDS.get, { savedSessionId }),
    create: request =>
      call<SessionDetail>(SESSION_LIBRARY_COMMANDS.create, { request }),
    updateConfig: request =>
      call<SessionDetail>(SESSION_LIBRARY_COMMANDS.updateConfig, { request }),
    rename: (savedSessionId, newName) =>
      call<SessionSummary>(SESSION_LIBRARY_COMMANDS.rename, { savedSessionId, newName }),
    remove: savedSessionId =>
      call<DeleteSessionResult>(SESSION_LIBRARY_COMMANDS.remove, { savedSessionId }),
    setFavorite: (savedSessionId, favorite) =>
      call<SessionSummary>(SESSION_LIBRARY_COMMANDS.setFavorite, { savedSessionId, favorite }),
    move: (savedSessionId, folderId) =>
      call<SessionSummary>(SESSION_LIBRARY_COMMANDS.move, { savedSessionId, folderId }),
    setTags: (savedSessionId, tagNames) =>
      call<SessionSummary>(SESSION_LIBRARY_COMMANDS.setTags, { savedSessionId, tagNames }),
    duplicate: (savedSessionId, name = null) =>
      call<SessionDetail>(SESSION_LIBRARY_COMMANDS.duplicate, { savedSessionId, name: name ?? null }),
    batchUpdate: (ids, patch, expectedRevisions) =>
      call<SessionSummary[]>(
        SESSION_LIBRARY_COMMANDS.batchUpdate,
        expectedRevisions === undefined
          ? { ids, patch }
          : { ids, patch, expectedRevisions },
      ),
    batchDelete: ids =>
      call<BatchDeleteResult>(SESSION_LIBRARY_COMMANDS.batchDelete, { ids }),
    createFolder: (name, parentId = null) =>
      call<Folder>(SESSION_LIBRARY_COMMANDS.createFolder, { name, parentId: parentId ?? null }),
    renameFolder: (folderId, name) =>
      call<Folder>(SESSION_LIBRARY_COMMANDS.renameFolder, { folderId, name }),
    moveFolder: (folderId, parentId) =>
      call<Folder>(SESSION_LIBRARY_COMMANDS.moveFolder, { folderId, parentId }),
    deleteFolder: (folderId, recursive) =>
      call<DeleteFolderResult>(SESSION_LIBRARY_COMMANDS.deleteFolder, { folderId, recursive }),
    createTag: name =>
      call<Tag>(SESSION_LIBRARY_COMMANDS.createTag, { name }),
    renameTag: (tagId, name) =>
      call<Tag>(SESSION_LIBRARY_COMMANDS.renameTag, { tagId, name }),
    deleteTag: tagId =>
      call<DeleteTagResult>(SESSION_LIBRARY_COMMANDS.deleteTag, { tagId }),
    markUsed: savedSessionId =>
      call<SessionSummary>(SESSION_LIBRARY_COMMANDS.markUsed, { savedSessionId }),
    batchConnectPlan: ids =>
      call<BatchConnectPlan>(SESSION_LIBRARY_COMMANDS.batchConnectPlan, { ids }),
    listTemplates: () =>
      call<TemplateRecord[]>(SESSION_LIBRARY_COMMANDS.listTemplates),
    getTemplate: templateId =>
      call<TemplateRecord>(SESSION_LIBRARY_COMMANDS.getTemplate, { templateId }),
    saveTemplateFromSession: (savedSessionId, name) =>
      call<TemplateRecord>(SESSION_LIBRARY_COMMANDS.saveTemplateFromSession, {
        savedSessionId,
        name,
      }),
    deleteTemplate: templateId =>
      call<TemplateDeleteResult>(SESSION_LIBRARY_COMMANDS.deleteTemplate, { templateId }),
    exportLibrary: scope =>
      call<ExportResult | null>(SESSION_LIBRARY_COMMANDS.exportLibrary, { scope }),
    resetLibrary: () => call<LibraryResetResult>(SESSION_LIBRARY_COMMANDS.resetLibrary, undefined),
    importPreview: () =>
      call<ImportPreview | null>(SESSION_LIBRARY_COMMANDS.importPreview),
    importRepreview: expectedDigest =>
      call<ImportPreview>(SESSION_LIBRARY_COMMANDS.importRepreview, { expectedDigest }),
    importApply: (expectedDigest, decisions) =>
      call<ImportApplyResult>(SESSION_LIBRARY_COMMANDS.importApply, {
        expectedDigest,
        decisions,
      }),
    getDefinition: sessionId =>
      call<SessionDefinitionState>(SESSION_LIBRARY_COMMANDS.getDefinition, { sessionId }),
    bindInstance: (sessionId, savedSessionId) =>
      call<SessionDefinitionState>(SESSION_LIBRARY_COMMANDS.bindInstance, {
        sessionId,
        savedSessionId,
      }),
  };
}

/** Default service bound to the real Tauri `invoke`. Stateless and safe to share. */
export const sessionLibraryService: SessionLibraryService = createSessionLibraryService();

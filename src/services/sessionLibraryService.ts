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
  SessionDefinitionState,
  SessionDetail,
  SessionDraft,
  SessionSummary,
  SessionUpdateDraft,
  Tag,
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
  deleteTemplate(templateId: string): Promise<{ templateId: string }>;
  exportLibrary(path: string, scope: ExportScope): Promise<ExportResult>;
  importPreview(path: string): Promise<ImportPreview>;
  importApply(
    path: string,
    expectedDigest: string,
    decisions: ImportApplyDecision[],
  ): Promise<ImportApplyResult>;
  getDefinition(sessionId: string): Promise<SessionDefinitionState>;
  /** Attach an existing temporary runtime instance to a saved asset without reconnecting. */
  bindInstance(sessionId: string, savedSessionId: string): Promise<SessionDefinitionState>;
  updateDefinition(
    sessionId: string,
    expectedRevision: number,
    definition: unknown,
  ): Promise<SessionDefinitionState>;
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
  importPreview: "session_library_import_preview",
  importApply: "session_library_import_apply",
  getDefinition: "session_definition_get",
  bindInstance: "session_library_bind_instance",
  updateDefinition: "session_definition_update",
} as const;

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
      call<{ templateId: string }>(SESSION_LIBRARY_COMMANDS.deleteTemplate, { templateId }),
    exportLibrary: (path, scope) =>
      call<ExportResult>(SESSION_LIBRARY_COMMANDS.exportLibrary, { path, scope }),
    importPreview: path =>
      call<ImportPreview>(SESSION_LIBRARY_COMMANDS.importPreview, { path }),
    importApply: (path, expectedDigest, decisions) =>
      call<ImportApplyResult>(SESSION_LIBRARY_COMMANDS.importApply, {
        path,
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
    updateDefinition: (sessionId, expectedRevision, definition) =>
      call<SessionDefinitionState>(SESSION_LIBRARY_COMMANDS.updateDefinition, {
        sessionId,
        expectedRevision,
        definition,
      }),
  };
}

/** Default service bound to the real Tauri `invoke`. Stateless and safe to share. */
export const sessionLibraryService: SessionLibraryService = createSessionLibraryService();

/* Named command wrappers for call sites that prefer direct imports. */

export const sessionLibrarySnapshot = (): Promise<LibrarySnapshot> => sessionLibraryService.snapshot();
export const sessionLibraryGet = (savedSessionId: string): Promise<SessionDetail> =>
  sessionLibraryService.get(savedSessionId);
export const sessionLibraryCreate = (request: SessionDraft): Promise<SessionDetail> =>
  sessionLibraryService.create(request);
export const sessionLibraryUpdateConfig = (request: SessionUpdateDraft): Promise<SessionDetail> =>
  sessionLibraryService.updateConfig(request);
export const sessionLibraryRename = (savedSessionId: string, newName: string): Promise<SessionSummary> =>
  sessionLibraryService.rename(savedSessionId, newName);
export const sessionLibraryDelete = (savedSessionId: string): Promise<DeleteSessionResult> =>
  sessionLibraryService.remove(savedSessionId);
export const sessionLibrarySetFavorite = (
  savedSessionId: string,
  favorite: boolean,
): Promise<SessionSummary> => sessionLibraryService.setFavorite(savedSessionId, favorite);
export const sessionLibraryMove = (
  savedSessionId: string,
  folderId: string | null,
): Promise<SessionSummary> => sessionLibraryService.move(savedSessionId, folderId);
export const sessionLibrarySetTags = (
  savedSessionId: string,
  tagNames: string[],
): Promise<SessionSummary> => sessionLibraryService.setTags(savedSessionId, tagNames);
export const sessionLibraryDuplicate = (
  savedSessionId: string,
  name?: string | null,
): Promise<SessionDetail> => sessionLibraryService.duplicate(savedSessionId, name);
export const sessionLibraryBatchUpdate = (
  ids: string[],
  patch: BatchUpdatePatch,
  expectedRevisions?: Record<string, number>,
): Promise<SessionSummary[]> =>
  sessionLibraryService.batchUpdate(ids, patch, expectedRevisions);
export const sessionLibraryBatchDelete = (ids: string[]): Promise<BatchDeleteResult> =>
  sessionLibraryService.batchDelete(ids);
export const sessionLibraryCreateFolder = (
  name: string,
  parentId: string | null = null,
): Promise<Folder> => sessionLibraryService.createFolder(name, parentId);
export const sessionLibraryRenameFolder = (folderId: string, name: string): Promise<Folder> =>
  sessionLibraryService.renameFolder(folderId, name);
export const sessionLibraryMoveFolder = (folderId: string, parentId: string | null): Promise<Folder> =>
  sessionLibraryService.moveFolder(folderId, parentId);
export const sessionLibraryDeleteFolder = (
  folderId: string,
  recursive: boolean,
): Promise<DeleteFolderResult> => sessionLibraryService.deleteFolder(folderId, recursive);
export const sessionLibraryCreateTag = (name: string): Promise<Tag> =>
  sessionLibraryService.createTag(name);
export const sessionLibraryRenameTag = (tagId: string, name: string): Promise<Tag> =>
  sessionLibraryService.renameTag(tagId, name);
export const sessionLibraryDeleteTag = (tagId: string): Promise<DeleteTagResult> =>
  sessionLibraryService.deleteTag(tagId);
export const sessionLibraryMarkUsed = (savedSessionId: string): Promise<SessionSummary> =>
  sessionLibraryService.markUsed(savedSessionId);
export const sessionLibraryBatchConnectPlan = (ids: string[]): Promise<BatchConnectPlan> =>
  sessionLibraryService.batchConnectPlan(ids);
export const sessionLibraryTemplatesList = (): Promise<TemplateRecord[]> =>
  sessionLibraryService.listTemplates();
export const sessionLibraryTemplateGet = (templateId: string): Promise<TemplateRecord> =>
  sessionLibraryService.getTemplate(templateId);
export const sessionLibraryTemplateSaveFromSession = (
  savedSessionId: string,
  name: string,
): Promise<TemplateRecord> => sessionLibraryService.saveTemplateFromSession(savedSessionId, name);
export const sessionLibraryTemplateDelete = (templateId: string): Promise<{ templateId: string }> =>
  sessionLibraryService.deleteTemplate(templateId);
export const sessionLibraryExport = (path: string, scope: ExportScope): Promise<ExportResult> =>
  sessionLibraryService.exportLibrary(path, scope);
export const sessionLibraryImportPreview = (path: string): Promise<ImportPreview> =>
  sessionLibraryService.importPreview(path);
export const sessionLibraryImportApply = (
  path: string,
  expectedDigest: string,
  decisions: ImportApplyDecision[],
): Promise<ImportApplyResult> => sessionLibraryService.importApply(path, expectedDigest, decisions);
export const sessionDefinitionGet = (sessionId: string): Promise<SessionDefinitionState> =>
  sessionLibraryService.getDefinition(sessionId);
export const sessionDefinitionUpdate = (
  sessionId: string,
  expectedRevision: number,
  definition: unknown,
): Promise<SessionDefinitionState> =>
  sessionLibraryService.updateDefinition(sessionId, expectedRevision, definition);

export type { TemplateRecord, SessionDefinitionState };

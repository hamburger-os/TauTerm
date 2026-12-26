/**
 * 文件管理器面板
 *
 * 在右侧栏显示 SFTP 远程文件浏览器。
 * 支持目录浏览、远程文档打开/编辑、上传、下载、删除、重命名、新建文件/文件夹、
 * 多选批量操作、右键菜单、快捷键、传输进度条。
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import type { OverwritePolicy, SftpEntry } from "./types";
import { useFileManager } from "./hooks/useFileManager";
import { useMultiSelect } from "./hooks/useMultiSelect";
import { useSftpProgress } from "./hooks/useSftpProgress";
import BreadcrumbNav from "./BreadcrumbNav";
import FileList from "./FileList";
import FileGrid from "./FileGrid";
import InlinePrompt from "./InlinePrompt";
import CommonContextMenu, { type ContextMenuItem } from "../common/ContextMenu";
import Icon from "../common/Icon";
import TransferProgressBar from "./TransferProgressBar";
import { copyToClipboard } from "../../utils/clipboard";
import { getEntryIcon } from "./entryIcon";
import { canOpenAsDocument, isDirectory, isRegularFile, isSpecial, isSymlink } from "./entryKind";
import {
  activateEntry,
  classifyDownloadTargets,
  openLinkTargetLocation,
  readLinkTargetText,
  resolutionFailure,
  resolveEntry,
  type EntryActivationHandlers,
  type ResolvedEntry,
} from "./entryActivation";
import { useToast } from "../../context/ToastContext";
import { sftpErrorMessage } from "../../services/sftpErrors";
import { formatAppError } from "../../utils/appError";
import styles from "./FileManager.module.css";

const DeleteConfirmationDialog = lazy(() => import("./DeleteConfirmationDialog"));
const ConflictResolutionModal = lazy(() => import("./ConflictResolutionModal"));
const FilePropertiesModal = lazy(() => import("./FilePropertiesModal"));
const RemoteDocumentDialog = lazy(() => import("../FileEditor/RemoteDocumentDialog"));

type ViewMode = "list" | "grid";
const VIEW_MODE_STORAGE_KEY = "tauterm-file-manager-view-mode";

function readStoredViewMode(): ViewMode {
  try {
    return localStorage.getItem(VIEW_MODE_STORAGE_KEY) === "grid" ? "grid" : "list";
  } catch {
    return "list";
  }
}

interface FileManagerPanelProps {
  sessionId: string;
  isConnected: boolean;
  protocol?: "ftp" | "sftp";
  ftpClientId?: string;
}

export default function FileManagerPanel({
  sessionId,
  isConnected,
  protocol = "sftp",
  ftpClientId,
}: FileManagerPanelProps) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const panelRef = useRef<HTMLDivElement>(null);
  const conflictResolverRef = useRef<((policy: OverwritePolicy | null) => void) | null>(null);
  const [conflictCount, setConflictCount] = useState(0);
  const [conflictVisible, setConflictVisible] = useState(false);
  const [conflictAllowReplace, setConflictAllowReplace] = useState(true);
  const [deleteConfirmMessage, setDeleteConfirmMessage] = useState<string | null>(null);
  const [pendingDeleteTargets, setPendingDeleteTargets] = useState<SftpEntry[]>([]);
  const [dropActive, setDropActive] = useState(false);
  const dropInsideRef = useRef(false);

  const requestConflictPolicy = useCallback((count: number, allowReplace = true) => {
    return new Promise<OverwritePolicy | null>((resolve) => {
      conflictResolverRef.current?.(null);
      conflictResolverRef.current = resolve;
      setConflictCount(count);
      setConflictAllowReplace(allowReplace);
      setConflictVisible(true);
    });
  }, []);

  const resolveConflictPolicy = useCallback((policy: OverwritePolicy | null) => {
    setConflictVisible(false);
    const resolve = conflictResolverRef.current;
    conflictResolverRef.current = null;
    resolve?.(policy);
  }, []);

  useEffect(() => {
    return () => {
      conflictResolverRef.current?.(null);
      conflictResolverRef.current = null;
    };
  }, []);

  // ── View mode (list / grid) ─────────────────────────
  const [viewMode, setViewMode] = useState<ViewMode>(readStoredViewMode);
  const changeViewMode = useCallback((mode: ViewMode) => {
    setViewMode(mode);
    try {
      localStorage.setItem(VIEW_MODE_STORAGE_KEY, mode);
    } catch {
      // localStorage 不可用时静默忽略
    }
  }, []);

  // ── Core file manager state ────────────────────────
  const fm = useFileManager(sessionId, isConnected, protocol, ftpClientId);
  // 后端 SFTP 能力探测为 available=false（或命令以 unsupported 拒绝）时，
  // 面板显示“不可用 + 原因 + 重试”，而不是把原始传输错误抛给用户。
  const sftpUnavailable = fm.sftpAvailability !== null && !fm.sftpAvailability.available;
  const sftpUnavailableCode = sftpUnavailable ? fm.sftpAvailability?.code ?? null : null;
  const sftpUnavailableReason = sftpUnavailable
    ? (sftpUnavailableCode ? formatAppError({ code: sftpUnavailableCode }) : (fm.sftpAvailability?.reason ?? null))
    : null;
  // 错误横幅与不可用态共用的“重试”：只重跑当前操作。closed/timeout 由后端在
  // 下次调用时重建缓存会话；available=false 时强制后端刷新探测并重新打开起始目录。
  const handleRetrySftp = useCallback(() => {
    if (sftpUnavailable) {
      fm.retrySftp();
      return;
    }
    void fm.refresh();
  }, [fm, sftpUnavailable]);

  // ── Multi-select ────────────────────────────────────
  const ms = useMultiSelect(fm.entries);

  // ── Progress events ─────────────────────────────────
  const {
    progress,
    hideProgress,
    cancelTransfer,
    pauseAutoHide,
    resumeAutoHide,
  } = useSftpProgress(sessionId, protocol);

  // ── 监听父级空白区域右键事件 ──
  // 文件管理器面板内按钮/列表之外的大面积空白区域可能落在
  // RightSidebarPanel 的 DOM 范围内但不在 FileManagerPanel 的 panelRef 内。
  // 父级通过自定义事件通知面板触发空白区域菜单。
  //
  // Bug fix: 使用 ctxOpenedRef 防止同一右键事件触发两次菜单。
  // FileList 内右键通过 showContextMenu 直接打开菜单并设置 ref=true；
  // RightSidebarPanel 的 CustomEvent 会同步触发此 handler，通过 ref 跳过。
  const ctxOpenedRef = useRef(false);
  useEffect(() => {
    const handler = (e: Event) => {
      if (ctxOpenedRef.current) {
        if (import.meta.env.DEV) console.debug("[FileManager] custom event skipped: ctxOpenedRef already set");
        return;
      }
      const ce = e as CustomEvent<{ clientX: number; clientY: number; sessionId?: string }>;
      // 多会话场景：仅响应目标 session 的事件
      if (ce.detail.sessionId && ce.detail.sessionId !== sessionId) {
        return;
      }
      if (import.meta.env.DEV) console.debug("[FileManager] custom event → opening context menu, sessionId=", sessionId);
      setCtxX(ce.detail.clientX);
      setCtxY(ce.detail.clientY);
      setCtxTarget(null);
      setCtxVisible(true);
    };
    window.addEventListener("tauterm:filemanager-blank-context", handler);
    return () => window.removeEventListener("tauterm:filemanager-blank-context", handler);
  }, [sessionId]);

  // ── Context menu state ──────────────────────────────
  const [ctxVisible, setCtxVisible] = useState(false);
  const [ctxX, setCtxX] = useState(0);
  const [ctxY, setCtxY] = useState(0);
  const [ctxTarget, setCtxTarget] = useState<SftpEntry | null>(null);

  const showContextMenu = useCallback(
    (e: React.MouseEvent, entry: SftpEntry | null, _index?: number) => {
      e.preventDefault();
      if (import.meta.env.DEV) console.debug("[FileManager] showContextMenu direct → entry=", entry?.name ?? "<blank>", "sessionId=", sessionId);
      // Deduplicate only the current contextmenu event. Keeping this flag true
      // until the menu closes would incorrectly block a later right-click on the
      // RightSidebarPanel blank area while the first menu is still open.
      ctxOpenedRef.current = true;
      queueMicrotask(() => {
        ctxOpenedRef.current = false;
      });
      if (entry !== null) {
        ms.handleRightClick(entry);
      }
      setCtxX(e.clientX);
      setCtxY(e.clientY);
      setCtxTarget(entry);
      setCtxVisible(true);
    },
    [ms, sessionId],
  );

  const closeContextMenu = useCallback(() => {
    setCtxVisible(false);
    ctxOpenedRef.current = false;
  }, []);

  // ── Properties modal state ────────────────────────────
  const [propsVisible, setPropsVisible] = useState(false);
  const [propsTarget, setPropsTarget] = useState<SftpEntry | null>(null);
  const [propsInfo, setPropsInfo] = useState<SftpEntry | null>(null);
  const [propsResolution, setPropsResolution] = useState<ResolvedEntry | null>(null);
  const [propsLoading, setPropsLoading] = useState(false);
  const propsRequestGenerationRef = useRef(0);

  // ── Remote document state ─────────────────────────────
  const [documentVisible, setDocumentVisible] = useState(false);
  const [documentTarget, setDocumentTarget] = useState<SftpEntry | null>(null);
  // 链接解析是一次 RPC；解析期间的重复双击/回车必须被忽略，避免并发激活同一个条目。
  const activationInFlightRef = useRef(false);

  const closeDocument = useCallback(() => {
    setDocumentVisible(false);
    setDocumentTarget(null);
  }, []);

  // 激活副作用集中由 entryActivation 分派：面板只提供导航/打开/提示回调。
  const activationHandlers = useMemo<EntryActivationHandlers>(() => ({
    navigate: (path) => {
      fm.navigateTo(path);
      ms.clearSelection();
    },
    openDocument: (entry) => {
      setDocumentTarget(entry);
      setDocumentVisible(true);
    },
    notify: (messageKey) => {
      showToast("warning", t(messageKey));
    },
  }), [fm, ms, showToast, t]);

  /** 双击/Enter/“打开”的统一入口；符号链接只跟随一次。 */
  const handleActivate = useCallback(
    (explicitTarget?: SftpEntry) => {
      if (activationInFlightRef.current) return;
      const target = explicitTarget
        ?? (ms.selectedEntries.length === 1 ? ms.selectedEntries[0] : ctxTarget);
      if (!target) return;
      if (protocol === "ftp") {
        if (isDirectory(target)) activationHandlers.navigate(target.path);
        else if (isRegularFile(target)) void fm.downloadFiles([target]);
        return;
      }
      activationInFlightRef.current = true;
      void activateEntry(sessionId, target, activationHandlers).finally(() => {
        activationInFlightRef.current = false;
      });
    },
    [activationHandlers, ctxTarget, fm, ms.selectedEntries, protocol, sessionId],
  );

  // ── Entry click / double-click ──────────────────────
  const handleEntryClick = useCallback(
    (entry: SftpEntry, index: number, additiveKey: boolean, shiftKey: boolean) => {
      ms.handleClick(entry, index, additiveKey, shiftKey);
    },
    [ms],
  );

  const handleEntryDoubleClick = useCallback(
    (entry: SftpEntry) => {
      handleActivate(entry);
    },
    [handleActivate],
  );

  // ── Parent directory interactions ──────────────────
  const handleParentClick = useCallback(() => {
    ms.selectParent();
  }, [ms]);

  const handleGoUp = useCallback(() => {
    ms.clearSelection();
    fm.goUp();
  }, [fm, ms]);

  // ── Context menu actions ────────────────────────────
  const uploadPaths = useCallback(async (paths: string[], allowReplace: boolean) => {
    if (paths.length === 0) return;
    if (fm.currentPath === null) {
      showToast("warning", t("fileManager.startDirectoryUnavailable"));
      return;
    }
    const remoteDir = fm.currentPath === "/" ? "/" : `${fm.currentPath}/`;
    const existingNames = new Set(fm.entries.map((entry) => entry.name));
    const conflictCount = paths
      .map((path) => path.replace(/\\/g, "/").split("/").filter(Boolean).pop() || path)
      .filter((name) => existingNames.has(name))
      .length;

    // The listing can be stale. Only user consent permits replacing an original.
    let overwritePolicy: OverwritePolicy = "keep-both";
    if (conflictCount > 0 || protocol === "ftp") {
      const policy = await requestConflictPolicy(conflictCount, allowReplace);
      if (!policy) return;
      overwritePolicy = policy;
    }
    await fm.uploadFiles(paths, remoteDir, overwritePolicy);
  }, [fm, protocol, requestConflictPolicy, showToast, t]);

  const handleUpload = useCallback(async () => {
    if (!isConnected) {
      showToast("warning", t("fileManager.sessionDisconnected"));
      return;
    }
    // 起始目录尚未从后端解析出来时没有合法远端目标，不做 "/" 之类的猜测。
    if (fm.currentPath === null) {
      showToast("warning", t("fileManager.startDirectoryUnavailable"));
      return;
    }
    try {
      const selected = await open({ multiple: true });
      if (!selected) return;
      await uploadPaths(Array.isArray(selected) ? selected : [selected], true);
    } catch (e) {
      console.error("上传失败:", e);
      showToast("error", t("fileManager.uploadFailed", { error: sftpErrorMessage(e) }));
    }
  }, [fm.currentPath, isConnected, showToast, t, uploadPaths]);

  const handleUploadFolder = useCallback(async () => {
    if (protocol === "ftp") return;
    if (!isConnected) {
      showToast("warning", t("fileManager.sessionDisconnected"));
      return;
    }
    if (fm.currentPath === null) {
      showToast("warning", t("fileManager.startDirectoryUnavailable"));
      return;
    }

    try {
      const selected = await open({ directory: true, multiple: false });
      if (!selected) return;
      const localPath = typeof selected === "string" ? selected : selected;
      const folderName = localPath.replace(/\\/g, "/").split("/").filter(Boolean).pop() || localPath;
      const remoteDir = fm.currentPath === "/" ? "/" : `${fm.currentPath}/`;

      let overwritePolicy: OverwritePolicy = "keep-both";
      if (fm.entries.some((entry) => entry.name === folderName)) {
        const policy = await requestConflictPolicy(1, false);
        if (!policy) return;
        overwritePolicy = policy;
      }

      await fm.uploadFiles([localPath], remoteDir, overwritePolicy);
    } catch (error) {
      console.error("目录上传失败:", error);
      showToast("error", t("fileManager.uploadFailed", { error: sftpErrorMessage(error) }));
    }
  }, [fm, isConnected, requestConflictPolicy, showToast, t]);

  const handleDroppedPaths = useCallback(async (paths: string[]) => {
    try {
      // Native drops can include directories. FTP accepts files only, while
      // SFTP needs the conflict policies safe for a mixed file/directory batch.
      await uploadPaths(paths, protocol === "ftp");
    } catch (error) {
      console.error("拖放上传失败:", error);
      showToast("error", t("fileManager.uploadFailed", { error: sftpErrorMessage(error) }));
    }
  }, [protocol, showToast, t, uploadPaths]);

  const handleDroppedPathsRef = useRef(handleDroppedPaths);
  handleDroppedPathsRef.current = handleDroppedPaths;

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let scaleFactor = 1;

    getCurrentWindow()
      .scaleFactor()
      .then((factor) => {
        if (!disposed && Number.isFinite(factor) && factor > 0) scaleFactor = factor;
      })
      .catch(() => {});

    const isInsidePanel = (position: { x: number; y: number } | undefined) => {
      const panel = panelRef.current;
      if (!panel || !position) return dropInsideRef.current;
      const rect = panel.getBoundingClientRect();
      const x = position.x / scaleFactor;
      const y = position.y / scaleFactor;
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    };

    getCurrentWebview()
      .onDragDropEvent((event) => {
        if (disposed) return;
        const payload = event.payload;

        if (payload.type === "enter" || payload.type === "over") {
          const inside = isInsidePanel(payload.position);
          dropInsideRef.current = inside && isConnected;
          setDropActive(dropInsideRef.current);
          return;
        }

        if (payload.type === "drop") {
          const inside = isInsidePanel(payload.position);
          dropInsideRef.current = false;
          setDropActive(false);
          if (inside && isConnected && payload.paths.length > 0) {
            void handleDroppedPathsRef.current(payload.paths);
          }
          return;
        }

        dropInsideRef.current = false;
        setDropActive(false);
      })
      .then((dispose) => {
        if (disposed) dispose();
        else unlisten = dispose;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      dropInsideRef.current = false;
      unlisten?.();
    };
  }, [isConnected]);

  const handleNewFile = useCallback(() => {
    if (!isConnected) {
      showToast("warning", t("fileManager.sessionDisconnected"));
      return;
    }
    fm.setPromptMode("newFile");
    fm.setPromptValue("");
  }, [fm, isConnected, showToast, t]);

  const handleNewFolder = useCallback(() => {
    if (!isConnected) {
      showToast("warning", t("fileManager.sessionDisconnected"));
      return;
    }
    fm.setPromptMode("newFolder");
    fm.setPromptValue("");
  }, [fm, isConnected, showToast, t]);

  const handleDownload = useCallback(async () => {
    if (!isConnected) {
      showToast("warning", t("fileManager.sessionDisconnected"));
      return;
    }
    const targets =
      ms.selectedEntries.length > 0 ? ms.selectedEntries : ctxTarget ? [ctxTarget] : [];
    if (targets.length === 0) return;
    if (protocol === "ftp") {
      await fm.downloadFiles(targets.filter(isRegularFile));
      ms.clearSelection();
      return;
    }

    // 下载前先解析符号链接一次：目录目标走目录流程、文件目标走文件流程，
    // 断链与特殊文件目标不下载并给出原因。分类逻辑集中在 entryActivation。
    const classification = await classifyDownloadTargets(sessionId, targets);
    for (const notice of classification.notices) {
      showToast("warning", t(notice.messageKey));
    }
    const dirTargets = classification.directories;
    const fileTargets = classification.files;
    if (dirTargets.length === 0 && fileTargets.length === 0) {
      ms.clearSelection();
      return;
    }

    // Single directory → pick exact local folder, download into it
    if (dirTargets.length === 1 && fileTargets.length === 0) {
      const selected = await open({ directory: true, multiple: false });
      if (!selected) { ms.clearSelection(); return; }
      const localDir = typeof selected === "string" ? selected : selected;
      try {
        await fm.downloadDirectory(dirTargets[0].path, localDir);
      } catch {
        // Error handled by useFileManager error state
      }
      ms.clearSelection();
      return;
    }

    // Multiple directories → pick one local root, each dir becomes a subfolder
    let dirsFailed: string[] = [];
    if (dirTargets.length > 1 || (dirTargets.length >= 1 && fileTargets.length > 0)) {
      const localRoot = await open({ directory: true, multiple: false, title: t("fileManager.selectDownloadRoot") });
      if (!localRoot) {
        // User cancelled — abort entirely (don't silently proceed to files only)
        ms.clearSelection();
        return;
      }
      const rootDir = typeof localRoot === "string" ? localRoot : localRoot;
      dirsFailed = await fm.downloadDirectories(dirTargets, rootDir);
    }

    // Files (standalone or alongside dirs)
    if (fileTargets.length > 0) {
      await fm.downloadFiles(fileTargets);
    }

    // Report directory failures
    if (dirsFailed.length > 0) {
      showToast(
        "error",
        t("fileManager.downloadDirFailed", {
          count: dirsFailed.length,
          names: dirsFailed.join(", "),
        }),
      );
    }

    ms.clearSelection();
  }, [fm, ms, ctxTarget, isConnected, protocol, sessionId, showToast, t]);

  const handleRename = useCallback(() => {
    if (protocol === "ftp") return;
    const target = ms.selectedEntries.length === 1 ? ms.selectedEntries[0] : ctxTarget;
    if (target) {
      fm.setPromptTarget(target);
      fm.setPromptMode("rename");
      fm.setPromptValue(target.name);
    }
  }, [fm, ms, ctxTarget, protocol]);

  const handleCopyPath = useCallback(async () => {
    const target = ms.selectedEntries.length === 1 ? ms.selectedEntries[0] : ctxTarget;
    if (target) {
      try {
        await copyToClipboard(target.path);
      } catch {
        // Clipboard API may not be available
      }
    }
  }, [ms, ctxTarget]);

  // 打开链接目标位置：目录目标是目标本身，文件/特殊目标是目标所在目录。
  const handleOpenLinkTarget = useCallback(() => {
    const target = ms.selectedEntries.length === 1 ? ms.selectedEntries[0] : ctxTarget;
    if (!target || !isSymlink(target)) return;
    void openLinkTargetLocation(sessionId, target, activationHandlers);
  }, [activationHandlers, ms, sessionId, ctxTarget]);

  // 复制链接目标原文：解析由 entryActivation 完成，断链时按错误类别提示。
  const handleCopyLinkTarget = useCallback(async () => {
    const target = ms.selectedEntries.length === 1 ? ms.selectedEntries[0] : ctxTarget;
    if (!target || !isSymlink(target)) return;
    const { text, messageKey } = await readLinkTargetText(sessionId, target);
    if (text === null) {
      if (messageKey) showToast("warning", t(messageKey));
      return;
    }
    try {
      await copyToClipboard(text);
    } catch {
      // Clipboard API may not be available
    }
  }, [ms, ctxTarget, sessionId, showToast, t]);

  const handleDelete = useCallback(() => {
    const targets =
      ms.selectedEntries.length > 0 ? ms.selectedEntries : ctxTarget ? [ctxTarget] : [];
    if (targets.length === 0) return;

    // 递归删除只用于真实目录；符号链接只删除链接本身，确认文案要说明目标不会被删除。
    const hasDirs = targets.some((entry) => isDirectory(entry));
    const hasLinks = targets.some((entry) => isSymlink(entry));
    const message =
      targets.length === 1
        ? isDirectory(targets[0])
          ? t("fileManager.deleteDirConfirm", { name: targets[0].name })
          : isSymlink(targets[0])
            ? t("fileManager.deleteSymlinkConfirm", { name: targets[0].name })
            : t("fileManager.deleteConfirm", { name: targets[0].name })
        : hasDirs
          ? t("fileManager.confirmBatchDeleteWithDirs", { count: targets.length })
          : hasLinks
            ? t("fileManager.confirmBatchDeleteWithSymlinks", { count: targets.length })
            : t("fileManager.confirmBatchDelete", { count: targets.length });

    // Snapshot targets now: later selection/context-menu changes must not change what
    // the confirmation dialog is authorizing.
    setPendingDeleteTargets([...targets]);
    setDeleteConfirmMessage(message);
  }, [ms, ctxTarget, t]);

  const cancelDelete = useCallback(() => {
    setDeleteConfirmMessage(null);
    setPendingDeleteTargets([]);
  }, []);

  const confirmDelete = useCallback(async () => {
    const targets = pendingDeleteTargets;
    setDeleteConfirmMessage(null);
    setPendingDeleteTargets([]);
    if (targets.length === 0) return;
    try {
      const failed = await fm.deleteEntries(targets);
      if (failed.length > 0) {
        showToast(
          "error",
          t("fileManager.deleteFailed", {
            count: failed.length,
            names: failed.join(", "),
          }),
        );
        return;
      }
      ms.clearSelection();
    } catch (error) {
      showToast("error", sftpErrorMessage(error));
    }
  }, [fm, ms, pendingDeleteTargets, showToast, t]);

  const handleRefresh = useCallback(async () => {
    if (!isConnected) return;
    await fm.refresh();
    ms.clearSelection();
  }, [fm, ms, isConnected]);

  // ── 属性弹窗 ──────────────────────────────────────────
  const handleProperties = useCallback(async () => {
    const target = ms.selectedEntries.length === 1 ? ms.selectedEntries[0] : ctxTarget;
    if (!target) return;

    const generation = ++propsRequestGenerationRef.current;
    setPropsTarget(target);
    setPropsInfo(null);
    setPropsResolution(null);
    setPropsLoading(true);
    setPropsVisible(true);

    // 属性与链接解析并发读取；解析失败不是致命错误，属性仍按 stat / 条目回退展示。
    const [statResult, resolutionResult] = await Promise.allSettled([
      invoke<SftpEntry>("sftp_stat_cmd", {
        sessionId,
        remotePath: target.path,
      }),
      isSymlink(target) ? resolveEntry(sessionId, target.path) : Promise.resolve(null),
    ]);
    if (generation !== propsRequestGenerationRef.current) return;
    setPropsInfo(statResult.status === "fulfilled" ? statResult.value : target);
    if (resolutionResult.status === "fulfilled") {
      setPropsResolution(resolutionResult.value);
    } else if (isSymlink(target)) {
      setPropsResolution(resolutionFailure(target.path, resolutionResult.reason));
    }
    setPropsLoading(false);
  }, [sessionId, ms, ctxTarget]);

  const closeProperties = useCallback(() => {
    propsRequestGenerationRef.current += 1;
    setPropsVisible(false);
    setPropsLoading(false);
    setPropsTarget(null);
    setPropsInfo(null);
    setPropsResolution(null);
  }, []);

  // Connection loss invalidates transient file-service interactions such as context menus,
  // property reads and upload conflict prompts. RemoteDocumentDialog is intentionally not
  // closed here: dirty editor content stays mounted and Save becomes unavailable until reconnect.
  useEffect(() => {
    if (isConnected) return;
    closeContextMenu();
    cancelDelete();
    resolveConflictPolicy(null);
    closeProperties();
  }, [
    isConnected,
    closeContextMenu,
    cancelDelete,
    resolveConflictPolicy,
    closeProperties,
  ]);

  // ── Inline prompt actions ───────────────────────────
  const handlePromptConfirm = useCallback(
    async (value: string) => {
      const name = value.trim();
      if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
        showToast("error", t("fileManager.invalidName"));
        return;
      }

      try {
        if (fm.promptMode === "newFile") {
          await fm.createFile(name);
        } else if (fm.promptMode === "newFolder") {
          await fm.createFolder(name);
        } else if (fm.promptMode === "rename" && fm.promptTarget) {
          await fm.renameEntry(fm.promptTarget, name);
        }
      } catch (error) {
        showToast("error", sftpErrorMessage(error));
        return;
      }

      fm.setPromptMode(null);
      fm.setPromptTarget(null);
    },
    [fm, showToast, t],
  );

  const handlePromptCancel = useCallback(() => {
    fm.setPromptMode(null);
    fm.setPromptTarget(null);
  }, [fm]);

  // ── Keyboard shortcuts ──────────────────────────────
  const keydownStateRef = useRef({
    ctxVisible,
    fm,
    ms,
    closeContextMenu,
    handlePromptCancel,
    handleDelete,
    handleRename,
    handleCopyPath,
  });
  keydownStateRef.current = {
    ctxVisible,
    fm,
    ms,
    closeContextMenu,
    handlePromptCancel,
    handleDelete,
    handleRename,
    handleCopyPath,
  };

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      // 仅在面板聚焦或其子元素聚焦时响应
      if (!panelRef.current?.contains(document.activeElement)) return;
      const current = keydownStateRef.current;

      if (e.key === "Escape") {
        if (current.ctxVisible) {
          current.closeContextMenu();
          return;
        }
        if (current.fm.promptMode) {
          current.handlePromptCancel();
          return;
        }
        current.ms.clearSelection();
        return;
      }

      // 输入框激活时不处理快捷键
      const tag = (e.target as HTMLElement).tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;

      if (e.key === "Delete" && current.ms.selectedEntries.length > 0) {
        e.preventDefault();
        current.handleDelete();
      } else if (e.key === "F2" && current.ms.selectedEntries.length === 1) {
        e.preventDefault();
        current.handleRename();
      } else if (e.key === "c" && (e.ctrlKey || e.metaKey)) {
        if (current.ms.selectedEntries.length === 1) {
          e.preventDefault();
          void current.handleCopyPath();
        }
      } else if (e.key === "a" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        current.ms.selectAll(current.fm.entries);
      }
    };

    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, []);

  // ── Render ───────────────────────────────────────────
  const contextMenuSelectedCount =
    ms.selectedEntries.length > 0
      ? ms.selectedEntries.length
      : ctxTarget
        ? 1
        : 0;

  // ── Build context menu items ─────────────────────────
  const contextMenuItems = useMemo((): ContextMenuItem[] => {
    if (protocol === "ftp" && ctxTarget !== null) {
      return [
        ...(isDirectory(ctxTarget) ? [{ id: "open", label: t("fileManager.open") }] : []),
        ...(isRegularFile(ctxTarget) || ms.selectedEntries.some(isRegularFile)
          ? [{ id: "download", label: t("fileManager.download") }] : []),
        { id: "copyPath", label: t("fileManager.copyPath") },
        { id: "delete", label: t("fileManager.delete"), danger: true },
      ];
    }
    if (ctxTarget === null) {
      return [
        { id: "upload", label: t("fileManager.upload"), disabled: !isConnected || sftpUnavailable || fm.currentPath === null },
        ...(protocol === "sftp" ? [
          { id: "uploadFolder", label: t("fileManager.uploadFolder"), disabled: !isConnected || sftpUnavailable || fm.currentPath === null },
          { id: "newFile", label: t("fileManager.newFile"), disabled: !isConnected || sftpUnavailable || fm.currentPath === null },
        ] : []),
        { id: "newFolder", label: t("fileManager.newFolder"), disabled: !isConnected || sftpUnavailable || fm.currentPath === null },
        { id: "sep1", label: "", type: "separator" },
        { id: "refresh", label: t("fileManager.refresh"), disabled: !isConnected || sftpUnavailable },
      ];
    }

    if (contextMenuSelectedCount <= 1) {
      if (isDirectory(ctxTarget)) {
        return [
          { id: "open", label: t("fileManager.open") },
          { id: "sep-open-dl", label: "", type: "separator" },
          { id: "download", label: t("fileManager.download") },
          { id: "sep-dl", label: "", type: "separator" },
          { id: "rename", label: t("fileManager.rename") },
          { id: "copyPath", label: t("fileManager.copyPath") },
          { id: "sep3", label: "", type: "separator" },
          { id: "delete", label: t("fileManager.delete"), danger: true },
          { id: "sep4", label: "", type: "separator" },
          { id: "properties", label: t("fileManager.properties") },
        ];
      }
      if (isSymlink(ctxTarget)) {
        return [
          { id: "open", label: t("fileManager.open") },
          { id: "openLinkTarget", label: t("fileManager.openLinkTarget") },
          { id: "sep-open-dl", label: "", type: "separator" },
          { id: "download", label: t("fileManager.download") },
          { id: "sep-dl", label: "", type: "separator" },
          { id: "rename", label: t("fileManager.rename") },
          { id: "copyPath", label: t("fileManager.copyPath") },
          { id: "copyLinkTarget", label: t("fileManager.copyLinkTarget") },
          { id: "sep3", label: "", type: "separator" },
          { id: "delete", label: t("fileManager.delete"), danger: true },
          { id: "sep4", label: "", type: "separator" },
          { id: "properties", label: t("fileManager.properties") },
        ];
      }
      // 普通文件：打开 + 下载；特殊文件（FIFO/socket/设备）不提供这两项。
      const items: ContextMenuItem[] = [];
      if (canOpenAsDocument(ctxTarget)) {
        items.push(
          { id: "open", label: t("fileManager.open") },
          { id: "sep-open-dl", label: "", type: "separator" },
        );
      }
      if (!isSpecial(ctxTarget)) {
        items.push(
          { id: "download", label: t("fileManager.download") },
          { id: "sep5", label: "", type: "separator" },
        );
      }
      items.push(
        { id: "rename", label: t("fileManager.rename") },
        { id: "copyPath", label: t("fileManager.copyPath") },
        { id: "sep6", label: "", type: "separator" },
        { id: "delete", label: t("fileManager.delete"), danger: true },
        { id: "sep7", label: "", type: "separator" },
        { id: "properties", label: t("fileManager.properties") },
      );
      return items;
    }

    // Multi-select
    return [
      {
        id: "download",
        label: t("fileManager.batchDownload", { count: contextMenuSelectedCount }),
      },
      { id: "sep8", label: "", type: "separator" },
      {
        id: "delete",
        label: t("fileManager.batchDelete", { count: contextMenuSelectedCount }),
        danger: true,
      },
    ];
  }, [ctxTarget, contextMenuSelectedCount, fm.currentPath, isConnected, ms.selectedEntries, protocol, sftpUnavailable, t]);

  const handleContextMenuSelect = useCallback(
    (id: string) => {
      closeContextMenu(); // 立即关闭菜单（防御性：CommonContextMenu 也会调 onClose，但原生对话框可能阻塞渲染）
      switch (id) {
        case "upload": void handleUpload(); break;
        case "uploadFolder": void handleUploadFolder(); break;
        case "newFile": handleNewFile(); break;
        case "newFolder": handleNewFolder(); break;
        case "refresh": void handleRefresh(); break;
        case "open": void handleActivate(); break;
        case "openLinkTarget": void handleOpenLinkTarget(); break;
        case "copyLinkTarget": void handleCopyLinkTarget(); break;
        case "download": void handleDownload(); break;
        case "rename": handleRename(); break;
        case "copyPath": void handleCopyPath(); break;
        case "properties": void handleProperties(); break;
        case "delete": handleDelete(); break;
      }
    },
    [
      closeContextMenu,
      handleUpload, handleUploadFolder, handleNewFile, handleNewFolder, handleRefresh,
      handleActivate, handleOpenLinkTarget, handleCopyLinkTarget, handleDownload, handleRename,
      handleCopyPath, handleProperties, handleDelete,
    ],
  );

  return (
    <div
      ref={panelRef}
      className={styles.panel}
      tabIndex={-1}
    >
      {dropActive && (
        <div className={styles.dropOverlay} aria-hidden="true">
          <Icon name="upload" size="lg" />
          <span>{t("fileManager.dropToUpload")}</span>
        </div>
      )}
      {/* 面包屑导航 */}
      <BreadcrumbNav
        segments={fm.breadcrumbSegments}
        onNavigate={(path) => {
          fm.navigateTo(path);
          ms.clearSelection();
        }}
      />

      {/* 工具栏 */}
      <div className={styles.toolbar}>
        <div className={styles.toolbarActions}>
          <button
            type="button"
            className={`${styles.toolbarBtn} liquid-glass-ghost-button`}
            onClick={handleRefresh}
            disabled={!isConnected || sftpUnavailable}
            title={t("fileManager.refresh")}
            aria-label={t("fileManager.refresh")}
          >
            <Icon name="refresh" size="sm" />
          </button>
          {protocol === "sftp" && <button
            type="button"
            className={`${styles.toolbarBtn} liquid-glass-ghost-button`}
            onClick={handleNewFile}
            disabled={!isConnected || sftpUnavailable || fm.currentPath === null}
            title={t("fileManager.newFile")}
            aria-label={t("fileManager.newFile")}
          >
            <Icon name="file" size="sm" />
          </button>}
          <button
            type="button"
            className={`${styles.toolbarBtn} liquid-glass-ghost-button`}
            onClick={handleNewFolder}
            disabled={!isConnected || sftpUnavailable || fm.currentPath === null}
            title={t("fileManager.newFolder")}
            aria-label={t("fileManager.newFolder")}
          >
            <Icon name="folder" size="sm" />
          </button>
          <button
            type="button"
            className={`${styles.toolbarBtn} liquid-glass-ghost-button`}
            onClick={handleUpload}
            disabled={!isConnected || sftpUnavailable || fm.currentPath === null}
            title={t("fileManager.upload")}
            aria-label={t("fileManager.upload")}
          >
            <Icon name="upload" size="sm" />
          </button>
        </div>
        <button
          type="button"
          className={`${styles.toolbarBtn} ${styles.viewToggleBtn} liquid-glass-ghost-button`}
          onClick={() => changeViewMode(viewMode === "list" ? "grid" : "list")}
          title={viewMode === "list" ? t("fileManager.switchToGrid") : t("fileManager.switchToList")}
          aria-label={viewMode === "list" ? t("fileManager.switchToGrid") : t("fileManager.switchToList")}
        >
          <Icon name={viewMode === "list" ? "view-grid" : "view-list"} size="sm" />
        </button>
      </div>

      {/* 内联输入提示（新建/重命名） */}
      <InlinePrompt
        visible={fm.promptMode !== null}
        defaultValue={fm.promptMode === "rename" ? fm.promptValue : ""}
        placeholder={
          fm.promptMode === "newFile"
            ? t("fileManager.newFilePrompt")
            : undefined
        }
        onConfirm={handlePromptConfirm}
        onCancel={handlePromptCancel}
      />

      {/* 文件列表 / 网格 */}
      {viewMode === "list" ? (
        <FileList
          entries={fm.entries}
          loading={fm.loading}
          error={fm.error}
          selectedPaths={ms.selectedPaths}
          sortField={fm.sortField}
          sortDirection={fm.sortDirection}
          onSortChange={fm.setSortField}
          onEntryClick={handleEntryClick}
          onEntryDoubleClick={handleEntryDoubleClick}
          onContextMenu={showContextMenu}
          onClearError={fm.clearError}
          showParentDir={fm.currentPath !== null && fm.currentPath !== "/"}
          onGoUp={handleGoUp}
          parentSelected={ms.parentSelected}
          onParentClick={handleParentClick}
          showProgress={progress.visible}
          unavailable={sftpUnavailable}
          unavailableReason={sftpUnavailableReason}
          onRetry={handleRetrySftp}
        />
      ) : (
        <FileGrid
          entries={fm.entries}
          loading={fm.loading}
          error={fm.error}
          selectedPaths={ms.selectedPaths}
          onEntryClick={handleEntryClick}
          onEntryDoubleClick={handleEntryDoubleClick}
          onContextMenu={showContextMenu}
          onClearError={fm.clearError}
          showParentDir={fm.currentPath !== null && fm.currentPath !== "/"}
          onGoUp={handleGoUp}
          parentSelected={ms.parentSelected}
          onParentClick={handleParentClick}
          showProgress={progress.visible}
          unavailable={sftpUnavailable}
          unavailableReason={sftpUnavailableReason}
          onRetry={handleRetrySftp}
        />
      )}

      {/* 传输进度条 */}
      <TransferProgressBar
        visible={progress.visible}
        fileName={progress.fileName}
        direction={progress.direction}
        percent={progress.percent}
        phase={progress.phase}
        speed={progress.speed}
        error={progress.error}
        fileIndex={progress.fileIndex}
        totalFiles={progress.totalFiles}
        aggregatePercent={
          progress.aggregateTotal > 0
            ? progress.aggregateBytes >= progress.aggregateTotal
              ? 100
              : Math.min(
                  99,
                  Math.floor((progress.aggregateBytes / progress.aggregateTotal) * 100),
                )
            : undefined
        }
        onClose={() => {
          if (
            progress.phase === "completed"
            || progress.phase === "failed"
            || progress.phase === "cancelled"
          ) {
            hideProgress();
          } else if (progress.phase !== "cancelling") {
            void cancelTransfer();
          }
        }}
        onMouseEnter={pauseAutoHide}
        onMouseLeave={resumeAutoHide}
      />

      {/* 右键菜单 */}
      <CommonContextMenu
        state={{ x: ctxX, y: ctxY, visible: ctxVisible, session: null }}
        items={contextMenuItems}
        onSelect={handleContextMenuSelect}
        onClose={closeContextMenu}
        header={
          ctxTarget === null
            ? null
            : contextMenuSelectedCount <= 1
              ? {
                  icon: getEntryIcon(ctxTarget),
                  label: ctxTarget.name,
                }
              : {
                  icon: <Icon name="clipboard" size="sm" />,
                  label: t("fileManager.selectedCount", { count: contextMenuSelectedCount }),
                }
        }
      />

      <Suspense fallback={null}>
        {deleteConfirmMessage !== null && (
          <DeleteConfirmationDialog
            message={deleteConfirmMessage}
            onConfirm={() => void confirmDelete()}
            onCancel={cancelDelete}
          />
        )}

        {conflictVisible && (
          <ConflictResolutionModal
            visible
            conflictCount={conflictCount}
            allowReplace={conflictAllowReplace}
            ftp={protocol === "ftp"}
            onResolve={resolveConflictPolicy}
          />
        )}

        {/* 文件属性弹窗 */}
        {propsVisible && (
          <FilePropertiesModal
            visible
            entry={propsTarget}
            statInfo={propsInfo}
            resolution={propsResolution}
            loading={propsLoading}
            onClose={closeProperties}
            sessionId={sessionId}
            onChmodComplete={() => {
              if (!propsTarget) return;
              const target = propsTarget;
              const generation = ++propsRequestGenerationRef.current;
              // Keep the existing metadata visible while refreshing after chmod.
              // Replacing the whole body with a loading state would unmount the
              // focused controls and create an unnecessary visual/focus flash.
              invoke<SftpEntry>("sftp_stat_cmd", {
                sessionId,
                remotePath: target.path,
              })
                .then((info) => {
                  if (generation === propsRequestGenerationRef.current) {
                    setPropsInfo(info);
                  }
                })
                .catch((error) => {
                  if (generation === propsRequestGenerationRef.current) {
                    showToast("error", sftpErrorMessage(error));
                  }
                });
            }}
          />
        )}

        {documentVisible && documentTarget && (
          <RemoteDocumentDialog
            visible
            sessionId={sessionId}
            entry={documentTarget}
            isConnected={isConnected}
            onClose={closeDocument}
            onSaved={() => {
              if (isConnected) void fm.refresh();
            }}
          />
        )}
      </Suspense>
    </div>
  );
}

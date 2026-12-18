import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useTranslation } from "react-i18next";
import { useSession } from "../../context/SessionContext";
import { useSessionLibrary } from "../../context/SessionLibraryContext";
import { useLayoutResize } from "../../hooks/useLayoutResize";
import Icon from "../common/Icon";
import type { TemplateRecord } from "../../core/session-library";
import { shortcutTitle, useShortcuts } from "../../shortcuts/useShortcuts";
import { ACTION_IDS } from "../../shortcuts/actionIds";
import SessionActivityPanel from "../SessionLibrary/SessionActivityPanel";
import SessionLibraryPanel from "../SessionLibrary/SessionLibraryPanel";
import styles from "./SessionSidebar.module.css";

const SIDEBAR_PREFS_KEY = "ui.sessionSidebar";
const ACTIVITY_MIN = 84;
const LIBRARY_MIN = 140;
const ACTIVITY_DEFAULT = 210;

interface SidebarPrefs {
  activityHeight: number;
  activityCollapsed: boolean;
  libraryCollapsed: boolean;
}

const DEFAULT_PREFS: SidebarPrefs = {
  activityHeight: ACTIVITY_DEFAULT,
  activityCollapsed: false,
  libraryCollapsed: false,
};

function sanitizePrefs(value: unknown): SidebarPrefs {
  const raw = (value && typeof value === "object" ? value : {}) as Partial<SidebarPrefs>;
  const height = typeof raw.activityHeight === "number" && Number.isFinite(raw.activityHeight)
    ? Math.min(520, Math.max(ACTIVITY_MIN, Math.round(raw.activityHeight)))
    : ACTIVITY_DEFAULT;
  return {
    activityHeight: height,
    activityCollapsed: raw.activityCollapsed === true,
    libraryCollapsed: raw.libraryCollapsed === true,
  };
}

interface SessionSidebarProps {
  onNewSession?: () => void;
  onQuickConnect?: () => void;
  onEditAsset?: (assetId: string) => void;
  onSaveInstanceAs?: (sessionId: string) => void;
  onRequestDeleteAssets?: (assetIds: string[], folderId?: string) => void;
  onUseTemplate?: (template: TemplateRecord) => void;
  onSettingsClick?: () => void;
}

/**
 * Left sidebar shell: Active Sessions (runtime/restored instances and channels)
 * above, Saved Sessions library below. Directory selection lives entirely inside
 * the library panel and never changes workspace/send target.
 */
export default function SessionSidebar({
  onNewSession,
  onQuickConnect,
  onEditAsset,
  onSaveInstanceAs,
  onRequestDeleteAssets,
  onUseTemplate,
  onSettingsClick,
}: SessionSidebarProps) {
  const { t } = useTranslation();
  const shortcuts = useShortcuts();
  const { state: sessionState } = useSession();
  const { snapshot } = useSessionLibrary();
  const [prefs, setPrefs] = useState<SidebarPrefs>(DEFAULT_PREFS);
  const [prefsReady, setPrefsReady] = useState(false);
  const [isResizingSections, setIsResizingSections] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const persistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const startResize = useLayoutResize("row-resize");

  useEffect(() => {
    let cancelled = false;
    invoke<string | null>("get_config", { key: SIDEBAR_PREFS_KEY })
      .then(raw => {
        if (cancelled) return;
        if (raw) {
          try { setPrefs(sanitizePrefs(JSON.parse(raw))); } catch { /* keep defaults */ }
        }
      })
      .catch(() => { /* keep defaults */ })
      .finally(() => { if (!cancelled) setPrefsReady(true); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!prefsReady) return;
    if (persistTimerRef.current) clearTimeout(persistTimerRef.current);
    persistTimerRef.current = setTimeout(() => {
      persistTimerRef.current = null;
      void invoke("set_config", { key: SIDEBAR_PREFS_KEY, value: JSON.stringify(prefs) }).catch(error => {
        console.warn("SessionSidebar: failed to persist sidebar preferences:", error);
      });
    }, 200);
    return () => {
      if (persistTimerRef.current) {
        clearTimeout(persistTimerRef.current);
        persistTimerRef.current = null;
      }
    };
  }, [prefs, prefsReady]);

  const maxActivityHeight = useCallback((): number => {
    const bodyHeight = bodyRef.current?.getBoundingClientRect().height ?? 600;
    return Math.max(ACTIVITY_MIN + 40, Math.round(bodyHeight - LIBRARY_MIN));
  }, []);

  const clampActivityHeight = useCallback((height: number): number => {
    return Math.min(maxActivityHeight(), Math.max(ACTIVITY_MIN, Math.round(height)));
  }, [maxActivityHeight]);

  const handleResizeMouseDown = useCallback((event: React.MouseEvent) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const startY = event.clientY;
    const startHeight = prefs.activityHeight;
    setIsResizingSections(true);
    startResize(move => {
      const next = clampActivityHeight(startHeight + move.clientY - startY);
      setPrefs(previous => previous.activityHeight === next ? previous : { ...previous, activityHeight: next });
    }, () => {
      setIsResizingSections(false);
    });
  }, [prefs.activityHeight, clampActivityHeight, startResize]);

  const handleResizeKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    let next = prefs.activityHeight;
    if (event.key === "ArrowUp") next = clampActivityHeight(next - 16);
    else if (event.key === "ArrowDown") next = clampActivityHeight(next + 16);
    else if (event.key === "Home") next = ACTIVITY_MIN;
    else next = maxActivityHeight();
    setPrefs(previous => ({ ...previous, activityHeight: next }));
  }, [prefs.activityHeight, clampActivityHeight, maxActivityHeight]);

  const activityCount = sessionState.tabs.filter(tab => !tab.parentId).length;
  const libraryCount = snapshot?.sessions.length ?? 0;
  const bothExpanded = !prefs.activityCollapsed && !prefs.libraryCollapsed;

  return (
    <div className={styles.sidebar}>
      <div className={styles.header}>
        <span className={styles.title}>{t("sessionLibrary.title")}</span>
        <div className={styles.headerActions}>
          <button
            type="button"
            data-testid="quick-connect-button"
            className={`${styles.addBtn} liquid-glass-button`}
            onClick={(event) => {
              event.currentTarget.focus();
              onQuickConnect?.();
            }}
            title={t("sessionLibrary.quickConnectHint")}
            aria-label={t("sessionLibrary.quickConnect")}
          >
            <Icon name="connection" size="sm" />
          </button>
          <button
            type="button"
            data-testid="new-session-button"
            className={`${styles.addBtn} liquid-glass-button`}
            onClick={(event) => {
              event.currentTarget.focus();
              onNewSession?.();
            }}
            title={shortcutTitle(t("session.newSession"), shortcuts, ACTION_IDS.SESSION_NEW)}
            aria-label={t("session.newSession")}
          >
            <Icon name="plus" size="md" />
          </button>
        </div>
      </div>

      <div className={styles.body} ref={bodyRef}>
        <section
          className={`${styles.section} ${styles.activitySection}`}
          style={{ flex: prefs.libraryCollapsed && !prefs.activityCollapsed ? "1 1 0" : "0 0 auto", minHeight: 0 }}
        >
          <button
            type="button"
            className={styles.sectionHeader}
            data-testid="activity-section-toggle"
            aria-expanded={!prefs.activityCollapsed}
            onClick={() => setPrefs(previous => ({ ...previous, activityCollapsed: !previous.activityCollapsed }))}
          >
            <Icon name={prefs.activityCollapsed ? "chevron-right" : "chevron-down"} size="xs" />
            <span className={styles.sectionTitle}>{t("sessionLibrary.activityTitle")}</span>
            <span className={styles.sectionCount}>{activityCount}</span>
          </button>
          {!prefs.activityCollapsed && (
            <div
              className={styles.activityBody}
              style={prefs.libraryCollapsed ? { flex: 1, minHeight: 0 } : { height: prefs.activityHeight, minHeight: 0 }}
              data-testid="activity-list"
            >
              <SessionActivityPanel
                onEditAsset={onEditAsset}
                onSaveInstanceAs={onSaveInstanceAs}
                onRequestDeleteAssets={onRequestDeleteAssets}
              />
            </div>
          )}
        </section>

        {bothExpanded && (
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label={t("sessionLibrary.resizeSections")}
            aria-valuemin={ACTIVITY_MIN}
            aria-valuemax={maxActivityHeight()}
            aria-valuenow={Math.round(prefs.activityHeight)}
            tabIndex={0}
            data-testid="sidebar-section-resize"
            className={`${styles.sectionResizer} ${isResizingSections ? styles.sectionResizerActive : ""}`}
            onMouseDown={handleResizeMouseDown}
            onKeyDown={handleResizeKeyDown}
          >
            <span aria-hidden="true" />
          </div>
        )}

        <section
          className={`${styles.section} ${styles.librarySection}`}
          style={{ flex: prefs.libraryCollapsed ? "0 0 auto" : "1 1 0", minHeight: 0 }}
        >
          <button
            type="button"
            className={styles.sectionHeader}
            data-testid="library-section-toggle"
            aria-expanded={!prefs.libraryCollapsed}
            onClick={() => setPrefs(previous => ({ ...previous, libraryCollapsed: !previous.libraryCollapsed }))}
          >
            <Icon name={prefs.libraryCollapsed ? "chevron-right" : "chevron-down"} size="xs" />
            <span className={styles.sectionTitle}>{t("sessionLibrary.libraryTitle")}</span>
            <span className={styles.sectionCount}>{libraryCount}</span>
          </button>
          {!prefs.libraryCollapsed && (
            <div className={styles.libraryBody} data-testid="library-list">
              <SessionLibraryPanel
                onEditAsset={onEditAsset}
                onRequestDeleteAssets={onRequestDeleteAssets}
                onUseTemplate={onUseTemplate}
              />
            </div>
          )}
        </section>
      </div>

      {/* 底部：设置按钮 */}
      <div className={styles.bottomSection}>
        <button
          className={`${styles.settingsBtn} liquid-glass-button`}
          onClick={onSettingsClick}
          title={t("sidebar.settings")}
        >
          <Icon name="settings" size="sm" className={styles.settingsIcon} />
          <span className={styles.settingsLabel}>{t("sidebar.settings")}</span>
        </button>
      </div>
    </div>
  );
}

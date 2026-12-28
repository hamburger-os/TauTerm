import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useModalFocus } from "../common/useModalFocus";
import ConfirmDialog from "../common/ConfirmDialog";
import GlassButton from "../common/GlassButton";
import Icon from "../common/Icon";
import {
  BUILTIN_HIGHLIGHT_PROFILES,
  DEFAULT_TRIGGER_COOLDOWN_MS,
  HIGHLIGHT_COLOR_TOKENS,
  buildSearchRegex,
  type HighlightColorPreset,
  type HighlightProfile,
  type HighlightRule,
  type SessionHighlightMode,
  type SessionHighlightOverride,
} from "../../core/terminal-highlights";
import styles from "./HighlightManagerDialog.module.css";

interface HighlightManagerDialogProps {
  open: boolean;
  onClose: () => void;
  personalProfiles: HighlightProfile[];
  sessionOverride: SessionHighlightOverride;
  matchCounts: Record<string, number>;
  isSavedSession: boolean;
  onSavePersonalProfiles: (next: HighlightProfile[]) => Promise<boolean>;
  onChangeSessionOverride: (next: SessionHighlightOverride) => Promise<void>;
  onResetCounts: () => void;
}

const COLOR_OPTIONS: HighlightColorPreset[] = ["red", "yellow", "green", "blue", "purple"];
const DRAFT_SAVE_DEBOUNCE_MS = 250;

function createEmptyRule(): HighlightRule {
  return {
    id: crypto.randomUUID(),
    name: "",
    enabled: true,
    pattern: "",
    isRegex: false,
    caseSensitive: false,
    scope: "match",
    color: "yellow",
    actions: { count: true, toast: false, sound: false, captureMarker: false },
    cooldownMs: DEFAULT_TRIGGER_COOLDOWN_MS,
  };
}

export default function HighlightManagerDialog({
  open,
  onClose,
  personalProfiles,
  sessionOverride,
  matchCounts,
  isSavedSession,
  onSavePersonalProfiles,
  onChangeSessionOverride,
  onResetCounts,
}: HighlightManagerDialogProps) {
  const { t } = useTranslation();
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  // Local draft prevents per-keystroke normalization/trimming from dropping
  // trailing spaces or deleting a profile when its name field is cleared mid-edit.
  const [draftProfiles, setDraftProfiles] = useState<HighlightProfile[]>(personalProfiles);
  const draftProfilesRef = useRef<HighlightProfile[]>(draftProfiles);
  draftProfilesRef.current = draftProfiles;
  const personalProfilesRef = useRef<HighlightProfile[]>(personalProfiles);
  personalProfilesRef.current = personalProfiles;
  const dirtyRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);

  const sanitizeDraftsForSave = useCallback((drafts: HighlightProfile[]): HighlightProfile[] => {
    const prevNames = new Map(personalProfilesRef.current.map(p => [p.id, p.name]));
    return drafts.map((profile, idx) => {
      const trimmed = profile.name.trim();
      const fallback = prevNames.get(profile.id)?.trim() || `${t("highlights.newProfileName")} ${idx + 1}`;
      return {
        ...profile,
        name: trimmed || fallback,
      };
    });
  }, [t]);

  const flushDrafts = useCallback(async (overrideList?: HighlightProfile[]): Promise<boolean> => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (!overrideList && !dirtyRef.current) return true;
    const toSave = sanitizeDraftsForSave(overrideList ?? draftProfilesRef.current);
    dirtyRef.current = false;
    return onSavePersonalProfiles(toSave);
  }, [onSavePersonalProfiles, sanitizeDraftsForSave]);

  const scheduleDraftFlush = useCallback(() => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
    }
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void flushDrafts();
    }, DRAFT_SAVE_DEBOUNCE_MS);
  }, [flushDrafts]);

  const handleClose = useCallback(() => {
    if (dirtyRef.current) {
      void flushDrafts();
    }
    onClose();
  }, [flushDrafts, onClose]);

  useModalFocus(dialogRef, { open, busy: false, onDismiss: handleClose });

  // Re-sync local draft from store when opening or when store changes externally while clean.
  useEffect(() => {
    if (!open) return;
    if (!dirtyRef.current) {
      setDraftProfiles(personalProfiles);
    }
  }, [open, personalProfiles]);

  useEffect(() => () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
  }, []);

  const allProfiles = useMemo(
    () => [...BUILTIN_HIGHLIGHT_PROFILES, ...draftProfiles],
    [draftProfiles],
  );
  const [selectedProfileId, setSelectedProfileId] = useState<string>(
    () => personalProfiles[0]?.id ?? BUILTIN_HIGHLIGHT_PROFILES[0].id,
  );
  const [deleteProfileId, setDeleteProfileId] = useState<string | null>(null);

  const selectedProfile = allProfiles.find(p => p.id === selectedProfileId) ?? allProfiles[0];
  const isBuiltin = Boolean(selectedProfile?.builtin);

  const handleModeChange = useCallback((mode: SessionHighlightMode) => {
    if (mode === "custom") {
      const currentDefaults = allProfiles.filter(p => p.enabledByDefault).map(p => p.id);
      void onChangeSessionOverride({
        mode: "custom",
        profileIds: sessionOverride.profileIds?.length
          ? sessionOverride.profileIds
          : currentDefaults.length > 0
            ? currentDefaults
            : [selectedProfile.id],
      });
    } else {
      void onChangeSessionOverride({ mode });
    }
  }, [allProfiles, onChangeSessionOverride, selectedProfile, sessionOverride.profileIds]);

  const handleToggleCustomProfile = useCallback((profileId: string) => {
    const current = new Set(sessionOverride.profileIds ?? []);
    if (current.has(profileId)) current.delete(profileId);
    else current.add(profileId);
    void onChangeSessionOverride({ mode: "custom", profileIds: Array.from(current) });
  }, [onChangeSessionOverride, sessionOverride.profileIds]);

  const handleCreateProfile = useCallback(async () => {
    const created: HighlightProfile = {
      id: crypto.randomUUID(),
      name: `${t("highlights.newProfileName")} ${draftProfilesRef.current.length + 1}`,
      enabledByDefault: true,
      rules: [createEmptyRule()],
      updatedAt: Date.now(),
    };
    const next = [...draftProfilesRef.current, created];
    setDraftProfiles(next);
    const saved = await flushDrafts(next);
    if (saved) setSelectedProfileId(created.id);
  }, [flushDrafts, t]);

  const handleDuplicateProfile = useCallback(async (source: HighlightProfile) => {
    const copy: HighlightProfile = {
      id: crypto.randomUUID(),
      name: `${source.name} (${t("highlights.copySuffix")})`,
      enabledByDefault: source.enabledByDefault,
      rules: source.rules.map(rule => ({ ...rule, id: crypto.randomUUID(), actions: { ...rule.actions } })),
      updatedAt: Date.now(),
    };
    const next = [...draftProfilesRef.current, copy];
    setDraftProfiles(next);
    const saved = await flushDrafts(next);
    if (saved) setSelectedProfileId(copy.id);
  }, [flushDrafts, t]);

  const updateSelectedProfile = useCallback((
    updater: (profile: HighlightProfile) => HighlightProfile,
    immediate = false,
  ) => {
    if (!selectedProfile || selectedProfile.builtin) return;
    const next = draftProfilesRef.current.map(profile =>
      profile.id === selectedProfile.id
        ? { ...updater(profile), updatedAt: Date.now() }
        : profile,
    );
    setDraftProfiles(next);
    draftProfilesRef.current = next;
    dirtyRef.current = true;
    if (immediate) {
      void flushDrafts(next);
    } else {
      scheduleDraftFlush();
    }
  }, [flushDrafts, scheduleDraftFlush, selectedProfile]);

  const confirmDeleteProfile = useCallback(async () => {
    if (!deleteProfileId) return;
    const next = draftProfilesRef.current.filter(profile => profile.id !== deleteProfileId);
    setDraftProfiles(next);
    const saved = await flushDrafts(next);
    if (saved) {
      setSelectedProfileId(next[0]?.id ?? BUILTIN_HIGHLIGHT_PROFILES[0].id);
    }
    setDeleteProfileId(null);
  }, [deleteProfileId, flushDrafts]);

  if (!open) return null;

  const totalMatches = Object.values(matchCounts).reduce((sum, count) => sum + count, 0);

  return createPortal(
    <div
      className={`${styles.overlay} glass-overlay`}
      onMouseDown={event => {
        if (event.target === event.currentTarget) handleClose();
      }}
    >
      <div
        ref={dialogRef}
        className={`${styles.dialog} liquid-glass`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="highlight-manager-dialog"
      >
        <div className={styles.header}>
          <div>
            <h2 id={titleId} className={styles.title}>{t("highlights.title")}</h2>
            <p className={styles.subtitle}>
              {isSavedSession ? t("highlights.scopeSavedHint") : t("highlights.scopeTemporaryHint")}
            </p>
          </div>
          <div className={styles.headerActions}>
            <span className={styles.countBadge}>
              {t("highlights.hitCount", { count: totalMatches })}
            </span>
            {totalMatches > 0 && (
              <GlassButton size="sm" variant="ghost" onClick={onResetCounts}>
                {t("highlights.resetCounts")}
              </GlassButton>
            )}
            <button
              type="button"
              className={`${styles.closeBtn} liquid-glass-ghost-button`}
              onClick={handleClose}
              aria-label={t("common.close")}
              data-modal-focus
            >
              <Icon name="close" size="sm" />
            </button>
          </div>
        </div>

        <div className={`${styles.overrideBar} liquid-control-surface`}>
          <span className={styles.overrideLabel}>{t("highlights.sessionMode")}</span>
          <div className="liquid-selector-strip" role="group" aria-label={t("highlights.sessionMode")}>
            {(["inherit", "custom", "disabled"] as const).map(mode => (
              <button
                key={mode}
                type="button"
                className={`liquid-glass-button liquid-selector-button ${sessionOverride.mode === mode ? "liquid-theme-selected" : ""}`}
                aria-pressed={sessionOverride.mode === mode}
                onClick={() => handleModeChange(mode)}
              >
                {t(`highlights.mode.${mode}`)}
              </button>
            ))}
          </div>
        </div>

        <div className={styles.body}>
          <div className={styles.profileList}>
            <div className={styles.listHeader}>
              <span>{t("highlights.profiles")}</span>
              <GlassButton size="sm" variant="secondary" onClick={() => { void handleCreateProfile(); }}>
                + {t("highlights.newProfile")}
              </GlassButton>
            </div>
            <div className={styles.listScroll}>
              {allProfiles.map(profile => {
                const isSelected = profile.id === selectedProfile?.id;
                const isCustomChecked = sessionOverride.mode === "custom"
                  && (sessionOverride.profileIds ?? []).includes(profile.id);
                return (
                  <div
                    key={profile.id}
                    className={`${styles.profileRow} liquid-interactive-row`}
                    data-current={isSelected}
                  >
                    {sessionOverride.mode === "custom" && (
                      <input
                        type="checkbox"
                        checked={isCustomChecked}
                        onChange={() => handleToggleCustomProfile(profile.id)}
                        aria-label={profile.name || t("highlights.newProfileName")}
                      />
                    )}
                    <button
                      type="button"
                      className={styles.profileSelectBtn}
                      aria-pressed={isSelected}
                      onClick={() => setSelectedProfileId(profile.id)}
                    >
                      <span className={styles.profileName}>{profile.name || t("highlights.newProfileName")}</span>
                      <span className={styles.profileMeta}>
                        {profile.builtin
                          ? t("highlights.builtinTag")
                          : profile.enabledByDefault
                            ? t("highlights.globalDefaultTag")
                            : t("highlights.personalTag")}
                      </span>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          {selectedProfile && (
            <div className={styles.editorPane}>
              <div className={styles.profileToolbar}>
                {isBuiltin ? (
                  <div className={styles.builtinBanner}>
                    <strong>{selectedProfile.name}</strong>
                    <span>{t("highlights.builtinReadonlyHint")}</span>
                  </div>
                ) : (
                  <>
                    <input
                      type="text"
                      className={`${styles.nameInput} liquid-glass-input`}
                      value={selectedProfile.name}
                      onChange={event => updateSelectedProfile(p => ({ ...p, name: event.target.value }))}
                      onBlur={() => { if (dirtyRef.current) void flushDrafts(); }}
                      aria-label={t("highlights.profileName")}
                    />
                    <label className={styles.checkLabel}>
                      <input
                        type="checkbox"
                        checked={selectedProfile.enabledByDefault}
                        onChange={event => updateSelectedProfile(p => ({ ...p, enabledByDefault: event.target.checked }), true)}
                      />
                      <span>{t("highlights.enabledByDefault")}</span>
                    </label>
                  </>
                )}
                <div className={styles.profileToolbarBtns}>
                  <GlassButton size="sm" variant="secondary" onClick={() => { void handleDuplicateProfile(selectedProfile); }}>
                    {t("highlights.duplicate")}
                  </GlassButton>
                  {!isBuiltin && (
                    <GlassButton size="sm" variant="danger" onClick={() => setDeleteProfileId(selectedProfile.id)}>
                      {t("common.delete")}
                    </GlassButton>
                  )}
                </div>
              </div>

              <div className={styles.rulesList}>
                {selectedProfile.rules.map(rule => {
                  const validation = buildSearchRegex(rule.pattern, {
                    caseSensitive: rule.caseSensitive,
                    isRegex: rule.isRegex,
                  });
                  const hits = matchCounts[rule.id] ?? 0;
                  return (
                    <div key={rule.id} className={`${styles.ruleCard} liquid-control-surface`}>
                      <div className={styles.ruleTopRow}>
                        <input
                          type="checkbox"
                          checked={rule.enabled}
                          disabled={isBuiltin}
                          onChange={event => updateSelectedProfile(p => ({
                            ...p,
                            rules: p.rules.map(r => r.id === rule.id ? { ...r, enabled: event.target.checked } : r),
                          }), true)}
                          aria-label={rule.name || rule.pattern || t("highlights.ruleNamePlaceholder")}
                        />
                        <input
                          type="text"
                          className={`${styles.ruleNameInput} liquid-glass-input`}
                          aria-label={t("highlights.ruleNamePlaceholder")}
                          value={rule.name}
                          disabled={isBuiltin}
                          placeholder={t("highlights.ruleNamePlaceholder")}
                          onChange={event => updateSelectedProfile(p => ({
                            ...p,
                            rules: p.rules.map(r => r.id === rule.id ? { ...r, name: event.target.value } : r),
                          }))}
                          onBlur={() => { if (dirtyRef.current) void flushDrafts(); }}
                        />
                        <input
                          type="text"
                          className={`${styles.rulePatternInput} liquid-glass-input`}
                          aria-label={t("highlights.patternPlaceholder")}
                          aria-invalid={Boolean(validation.error)}
                          aria-describedby={validation.error ? titleId + rule.id : undefined}
                          value={rule.pattern}
                          disabled={isBuiltin}
                          placeholder={t("highlights.patternPlaceholder")}
                          onChange={event => updateSelectedProfile(p => ({
                            ...p,
                            rules: p.rules.map(r => r.id === rule.id ? { ...r, pattern: event.target.value } : r),
                          }))}
                          onBlur={() => { if (dirtyRef.current) void flushDrafts(); }}
                        />
                        <span className={styles.ruleHits} title={t("highlights.hitCount", { count: hits })}>
                          {hits}
                        </span>
                        {!isBuiltin && (
                          <button
                            type="button"
                            className={`${styles.ruleDeleteBtn} liquid-glass-ghost-button`}
                            onClick={() => updateSelectedProfile(p => ({
                              ...p,
                              rules: p.rules.filter(r => r.id !== rule.id),
                            }), true)}
                            aria-label={t("common.delete")}
                          >
                            <Icon name="trash" size="xs" />
                          </button>
                        )}
                      </div>

                      {validation.error && (
                        <div id={titleId + rule.id} className={styles.ruleError} role="alert">
                          {validation.error === "pattern_too_long"
                            ? t("highlights.patternTooLong")
                            : t("search.invalidRegex")}
                        </div>
                      )}

                      <div className={styles.ruleMetaRow}>
                        <label className={styles.checkLabel}>
                          <input
                            type="checkbox"
                            aria-label={t("search.regex")}
                            checked={rule.isRegex}
                            disabled={isBuiltin}
                            onChange={event => updateSelectedProfile(p => ({
                              ...p,
                              rules: p.rules.map(r => r.id === rule.id ? { ...r, isRegex: event.target.checked } : r),
                            }), true)}
                          />
                          <span>Regex</span>
                        </label>
                        <label className={styles.checkLabel}>
                          <input
                            type="checkbox"
                            aria-label={t("search.caseSensitive")}
                            checked={rule.caseSensitive}
                            disabled={isBuiltin}
                            onChange={event => updateSelectedProfile(p => ({
                              ...p,
                              rules: p.rules.map(r => r.id === rule.id ? { ...r, caseSensitive: event.target.checked } : r),
                            }), true)}
                          />
                          <span>Aa</span>
                        </label>
                        <select
                          className={`${styles.compactSelect} liquid-glass-input liquid-glass-select`}
                          aria-label={t("highlights.scope")}
                          value={rule.scope}
                          disabled={isBuiltin}
                          onChange={event => updateSelectedProfile(p => ({
                            ...p,
                            rules: p.rules.map(r => r.id === rule.id ? { ...r, scope: event.target.value === "line" ? "line" : "match" } : r),
                          }), true)}
                        >
                          <option value="match">{t("highlights.scopeMatch")}</option>
                          <option value="line">{t("highlights.scopeLine")}</option>
                        </select>
                        <div className={styles.swatches} role="group" aria-label={t("highlights.color")}>
                          {COLOR_OPTIONS.map(color => (
                            <button
                              key={color}
                              type="button"
                              disabled={isBuiltin}
                              className={`${styles.swatch} ${rule.color === color ? styles.swatchActive : ""}`}
                              style={{ backgroundColor: HIGHLIGHT_COLOR_TOKENS[color].swatch }}
                          aria-label={t(`highlights.colors.${color}`)}
                              aria-pressed={rule.color === color}
                              onClick={() => updateSelectedProfile(p => ({
                                ...p,
                                rules: p.rules.map(r => r.id === rule.id ? { ...r, color } : r),
                              }), true)}
                            />
                          ))}
                        </div>
                        <label className={styles.checkLabel}>
                          <input
                            type="checkbox"
                            checked={rule.actions.toast}
                            disabled={isBuiltin}
                            onChange={event => updateSelectedProfile(p => ({
                              ...p,
                              rules: p.rules.map(r => r.id === rule.id ? { ...r, actions: { ...r.actions, toast: event.target.checked } } : r),
                            }), true)}
                          />
                          <span>{t("highlights.actionToast")}</span>
                        </label>
                        <label className={styles.checkLabel}>
                          <input
                            type="checkbox"
                            checked={rule.actions.sound}
                            disabled={isBuiltin}
                            onChange={event => updateSelectedProfile(p => ({
                              ...p,
                              rules: p.rules.map(r => r.id === rule.id ? { ...r, actions: { ...r.actions, sound: event.target.checked } } : r),
                            }), true)}
                          />
                          <span>{t("highlights.actionSound")}</span>
                        </label>
                        <label className={styles.checkLabel}>
                          <input
                            type="checkbox"
                            checked={rule.actions.captureMarker}
                            disabled={isBuiltin}
                            onChange={event => updateSelectedProfile(p => ({
                              ...p,
                              rules: p.rules.map(r => r.id === rule.id ? { ...r, actions: { ...r.actions, captureMarker: event.target.checked } } : r),
                            }), true)}
                          />
                          <span>{t("highlights.actionMarker")}</span>
                        </label>
                      </div>
                    </div>
                  );
                })}
                {!isBuiltin && (
                  <GlassButton
                    size="sm"
                    variant="secondary"
                    onClick={() => updateSelectedProfile(p => ({ ...p, rules: [...p.rules, createEmptyRule()] }), true)}
                  >
                    + {t("highlights.addRule")}
                  </GlassButton>
                )}
              </div>
            </div>
          )}
        </div>

        <ConfirmDialog
          open={deleteProfileId !== null}
          title={t("highlights.deleteProfileTitle")}
          message={t("highlights.deleteProfileMessage")}
          intent="danger"
          size="compact"
          onConfirm={() => { void confirmDeleteProfile(); }}
          onCancel={() => setDeleteProfileId(null)}
        />
      </div>
    </div>,
    document.body,
  );
}

import { useCallback, useId, useMemo, useRef, useState } from "react";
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
  useModalFocus(dialogRef, { open, busy: false, onDismiss: onClose });

  const allProfiles = useMemo(
    () => [...BUILTIN_HIGHLIGHT_PROFILES, ...personalProfiles],
    [personalProfiles],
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
      name: `${t("highlights.newProfileName")} ${personalProfiles.length + 1}`,
      enabledByDefault: true,
      rules: [createEmptyRule()],
      updatedAt: Date.now(),
    };
    const saved = await onSavePersonalProfiles([...personalProfiles, created]);
    if (saved) setSelectedProfileId(created.id);
  }, [onSavePersonalProfiles, personalProfiles, t]);

  const handleDuplicateProfile = useCallback(async (source: HighlightProfile) => {
    const copy: HighlightProfile = {
      id: crypto.randomUUID(),
      name: `${source.name} (${t("highlights.copySuffix")})`,
      enabledByDefault: source.enabledByDefault,
      rules: source.rules.map(rule => ({ ...rule, id: crypto.randomUUID(), actions: { ...rule.actions } })),
      updatedAt: Date.now(),
    };
    const saved = await onSavePersonalProfiles([...personalProfiles, copy]);
    if (saved) setSelectedProfileId(copy.id);
  }, [onSavePersonalProfiles, personalProfiles, t]);

  const updateSelectedProfile = useCallback((updater: (profile: HighlightProfile) => HighlightProfile) => {
    if (!selectedProfile || selectedProfile.builtin) return;
    const next = personalProfiles.map(profile =>
      profile.id === selectedProfile.id
        ? { ...updater(profile), updatedAt: Date.now() }
        : profile,
    );
    void onSavePersonalProfiles(next);
  }, [onSavePersonalProfiles, personalProfiles, selectedProfile]);

  const confirmDeleteProfile = useCallback(async () => {
    if (!deleteProfileId) return;
    const next = personalProfiles.filter(profile => profile.id !== deleteProfileId);
    const saved = await onSavePersonalProfiles(next);
    if (saved) {
      setSelectedProfileId(next[0]?.id ?? BUILTIN_HIGHLIGHT_PROFILES[0].id);
    }
    setDeleteProfileId(null);
  }, [deleteProfileId, onSavePersonalProfiles, personalProfiles]);

  if (!open) return null;

  const totalMatches = Object.values(matchCounts).reduce((sum, count) => sum + count, 0);

  return createPortal(
    <div
      className={`${styles.overlay} glass-overlay`}
      onMouseDown={event => {
        if (event.target === event.currentTarget) onClose();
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
              onClick={onClose}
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
                    className={`${styles.profileRow} ${isSelected ? "liquid-theme-selected" : ""}`}
                  >
                    {sessionOverride.mode === "custom" && (
                      <input
                        type="checkbox"
                        checked={isCustomChecked}
                        onChange={() => handleToggleCustomProfile(profile.id)}
                        aria-label={profile.name}
                      />
                    )}
                    <button
                      type="button"
                      className={styles.profileSelectBtn}
                      onClick={() => setSelectedProfileId(profile.id)}
                    >
                      <span className={styles.profileName}>{profile.name}</span>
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
                      aria-label={t("highlights.profileName")}
                    />
                    <label className={styles.checkLabel}>
                      <input
                        type="checkbox"
                        checked={selectedProfile.enabledByDefault}
                        onChange={event => updateSelectedProfile(p => ({ ...p, enabledByDefault: event.target.checked }))}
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
                          }))}
                          aria-label={rule.name || rule.pattern}
                        />
                        <input
                          type="text"
                          className={`${styles.ruleNameInput} liquid-glass-input`}
                          value={rule.name}
                          disabled={isBuiltin}
                          placeholder={t("highlights.ruleNamePlaceholder")}
                          onChange={event => updateSelectedProfile(p => ({
                            ...p,
                            rules: p.rules.map(r => r.id === rule.id ? { ...r, name: event.target.value } : r),
                          }))}
                        />
                        <input
                          type="text"
                          className={`${styles.rulePatternInput} liquid-glass-input`}
                          value={rule.pattern}
                          disabled={isBuiltin}
                          placeholder={t("highlights.patternPlaceholder")}
                          onChange={event => updateSelectedProfile(p => ({
                            ...p,
                            rules: p.rules.map(r => r.id === rule.id ? { ...r, pattern: event.target.value } : r),
                          }))}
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
                            }))}
                            aria-label={t("common.delete")}
                          >
                            <Icon name="trash" size="xs" />
                          </button>
                        )}
                      </div>

                      {validation.error && (
                        <div className={styles.ruleError} role="alert">
                          {validation.error === "pattern_too_long"
                            ? t("highlights.patternTooLong")
                            : t("search.invalidRegex")}
                        </div>
                      )}

                      <div className={styles.ruleMetaRow}>
                        <label className={styles.checkLabel}>
                          <input
                            type="checkbox"
                            checked={rule.isRegex}
                            disabled={isBuiltin}
                            onChange={event => updateSelectedProfile(p => ({
                              ...p,
                              rules: p.rules.map(r => r.id === rule.id ? { ...r, isRegex: event.target.checked } : r),
                            }))}
                          />
                          <span>Regex</span>
                        </label>
                        <label className={styles.checkLabel}>
                          <input
                            type="checkbox"
                            checked={rule.caseSensitive}
                            disabled={isBuiltin}
                            onChange={event => updateSelectedProfile(p => ({
                              ...p,
                              rules: p.rules.map(r => r.id === rule.id ? { ...r, caseSensitive: event.target.checked } : r),
                            }))}
                          />
                          <span>Aa</span>
                        </label>
                        <select
                          className={`${styles.compactSelect} liquid-glass-input liquid-glass-select`}
                          value={rule.scope}
                          disabled={isBuiltin}
                          onChange={event => updateSelectedProfile(p => ({
                            ...p,
                            rules: p.rules.map(r => r.id === rule.id ? { ...r, scope: event.target.value === "line" ? "line" : "match" } : r),
                          }))}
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
                              aria-label={color}
                              aria-pressed={rule.color === color}
                              onClick={() => updateSelectedProfile(p => ({
                                ...p,
                                rules: p.rules.map(r => r.id === rule.id ? { ...r, color } : r),
                              }))}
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
                            }))}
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
                            }))}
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
                            }))}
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
                    onClick={() => updateSelectedProfile(p => ({ ...p, rules: [...p.rules, createEmptyRule()] }))}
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

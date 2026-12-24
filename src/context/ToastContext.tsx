import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import Toast, { type ToastType } from "../components/common/Toast";
import styles from "../components/common/Toast.module.css";
import {
  addNotification,
  expireNotification,
  pauseNotification as pauseTimedNotification,
  removeNotification,
  resumeNotification as resumeTimedNotification,
  type TimedNotification,
} from "../core/notification-state";
import {
  degradedStartupHealthItems,
  startupHealthMessageKey,
} from "../core/startup-notices";
import { useStartupHealth } from "./platform-context";

export type { ToastType };

export interface ToastOptions {
  /** Stable deduplication key; a later toast with the same key refreshes the existing card. */
  key?: string;
  /** Auto-dismiss delay in ms. `null` keeps the notification until the user closes it. */
  durationMs?: number | null;
}

interface ToastContextValue {
  showToast: (type: ToastType, message: string, options?: ToastOptions) => void;
}

const ToastContext = createContext<ToastContextValue | null>(null);

const DEFAULT_TOAST_DURATION_MS = 5000;
const TOAST_ID_PREFIX = "toast:";
const HEALTH_ID_PREFIX = "health:";

/**
 * Global notification provider: one bottom-right stack owns both transient
 * operation toasts and persistent, closable startup-health notifications.
 *
 * Timers are provider-owned and use absolute deadlines, so adding/removing a
 * sibling toast or re-rendering never extends an existing notification. Timed
 * toasts pause on hover/focus; deduplication is by stable key.
 *
 * Startup Info items are not global alerts: only Degraded items enter this
 * stack, and the legacy-library notice is rendered inline by the Session Library.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const startupHealth = useStartupHealth();
  const [toasts, setToasts] = useState<TimedNotification[]>([]);
  const [dismissedHealthIds, setDismissedHealthIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const toastIdRef = useRef(0);
  const stackRef = useRef<HTMLDivElement>(null);
  const seenNotificationKeysRef = useRef<Set<string>>(new Set());

  const showToast = useCallback((type: ToastType, message: string, options?: ToastOptions) => {
    const key = options?.key ?? `${type}:${message}`;
    const durationMs = options?.durationMs === undefined
      ? DEFAULT_TOAST_DURATION_MS
      : options.durationMs;
    const newId = ++toastIdRef.current;
    const now = Date.now();

    setToasts(prev => addNotification(prev, { id: newId, type, message, key, durationMs, now }));
  }, []);

  const dismissNotification = useCallback((id: string) => {
    if (id.startsWith(HEALTH_ID_PREFIX)) {
      const healthId = id.slice(HEALTH_ID_PREFIX.length);
      setDismissedHealthIds(prev => {
        if (prev.has(healthId)) return prev;
        const next = new Set(prev);
        next.add(healthId);
        return next;
      });
      return;
    }
    const numericId = Number(id.slice(TOAST_ID_PREFIX.length));
    setToasts(prev => removeNotification(prev, numericId));
  }, []);

  const pauseNotification = useCallback((id: string) => {
    if (!id.startsWith(TOAST_ID_PREFIX)) return;
    const numericId = Number(id.slice(TOAST_ID_PREFIX.length));
    setToasts(prev => pauseTimedNotification(prev, numericId, Date.now()));
  }, []);

  const resumeNotification = useCallback((id: string) => {
    if (!id.startsWith(TOAST_ID_PREFIX)) return;
    const numericId = Number(id.slice(TOAST_ID_PREFIX.length));
    setToasts(prev => resumeTimedNotification(prev, numericId, Date.now()));
  }, []);

  // One scheduler for every timed toast. Each timeout is derived from the toast's
  // absolute deadline, so re-running this effect never restarts a sibling's countdown.
  useEffect(() => {
    const timers = toasts.flatMap(toast => {
      if (toast.expiresAt === null) return [];
      const deadline = toast.expiresAt;
      const delay = Math.max(0, deadline - Date.now());
      return [setTimeout(() => {
        setToasts(prev => expireNotification(prev, toast.id, deadline));
      }, delay)];
    });
    return () => {
      for (const timer of timers) clearTimeout(timer);
    };
  }, [toasts]);

  const contextValue = useMemo<ToastContextValue>(() => ({ showToast }), [showToast]);
  const healthNotifications = useMemo(
    () => degradedStartupHealthItems(startupHealth)
      .filter(item => !dismissedHealthIds.has(item.id)),
    [startupHealth, dismissedHealthIds],
  );
  const notificationKeys = [
    ...healthNotifications.map(item => `${HEALTH_ID_PREFIX}${item.id}`),
    ...toasts.map(toast => `${TOAST_ID_PREFIX}${toast.id}`),
  ];
  const notificationSignature = notificationKeys.join("\u0000");

  // Appended cards live below the fold once the stack is bounded. Reveal genuinely new
  // notifications without scrolling on same-key refreshes, pauses or dismissals.
  useEffect(() => {
    const stack = stackRef.current;
    const seen = seenNotificationKeysRef.current;
    const hasNewNotification = notificationKeys.some(key => !seen.has(key));
    seenNotificationKeysRef.current = new Set(notificationKeys);
    if (hasNewNotification && stack) {
      stack.scrollTop = stack.scrollHeight;
    }
  }, [notificationSignature]);

  return (
    <ToastContext.Provider value={contextValue}>
      {children}
      {(healthNotifications.length > 0 || toasts.length > 0) && (
        <div
          ref={stackRef}
          className={styles.stack}
          data-testid="notification-stack"
          role="region"
          aria-label={t("notifications.regionLabel")}
        >
          {healthNotifications.map(item => {
            const message = t(startupHealthMessageKey(item.id), {
              defaultValue: t("startupHealth.unknown"),
            });
            return (
              <Toast
                key={`${HEALTH_ID_PREFIX}${item.id}`}
                id={`${HEALTH_ID_PREFIX}${item.id}`}
                type="warning"
                message={message}
                persistent
                closeLabel={t("notifications.dismissStartupHealth", { message })}
                onClose={dismissNotification}
                onPause={pauseNotification}
                onResume={resumeNotification}
              />
            );
          })}
          {toasts.map(toast => (
            <Toast
              key={`${TOAST_ID_PREFIX}${toast.id}`}
              id={`${TOAST_ID_PREFIX}${toast.id}`}
              type={toast.type}
              message={toast.message}
              persistent={toast.persistent}
              closeLabel={t("notifications.dismissToast", { message: toast.message })}
              onClose={dismissNotification}
              onPause={pauseNotification}
              onResume={resumeNotification}
            />
          ))}
        </div>
      )}
    </ToastContext.Provider>
  );
}

/** 获取 showToast；必须在 ToastProvider 内使用 */
export function useToast(): ToastContextValue {
  const ctx = useContext(ToastContext);
  if (!ctx) {
    throw new Error("useToast 必须在 ToastProvider 内使用");
  }
  return ctx;
}

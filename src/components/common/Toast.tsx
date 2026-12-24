import { useEffect, useRef, useState, type FocusEvent } from "react";
import type { ToastType } from "../../core/notification-state";
import Icon from "./Icon";
import type { IconName } from "./Icon";
import styles from "./Toast.module.css";

export type { ToastType };

interface ToastProps {
  /** Stable notification id (`toast:<n>` or `health:<startup item id>`). */
  id: string;
  type: ToastType;
  message: string;
  /** Persistent notifications stay until closed; timed toasts live in ToastContext. */
  persistent?: boolean;
  /** Message-specific accessible name for the close button. */
  closeLabel: string;
  /** Provider-owned callbacks; the card never schedules its own timer. */
  onClose: (id: string) => void;
  onPause?: (id: string) => void;
  onResume?: (id: string) => void;
}

/** Notification icon mapping */
const iconMap: Record<ToastType, IconName> = {
  success: "check",
  error: "x-circle",
  warning: "warning",
  info: "info",
};

/**
 * One card in the global bottom-right notification stack.
 *
 * Timers are owned by `ToastContext` and use absolute deadlines, so re-rendering
 * never extends an existing notification. Hovering or focusing a timed toast
 * pauses its countdown.
 */
export default function Toast({
  id,
  type,
  message,
  persistent = false,
  closeLabel,
  onClose,
  onPause,
  onResume,
}: ToastProps) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = !persistent && (hovered || focused);
  const pausedRef = useRef(false);

  useEffect(() => {
    if (persistent || paused === pausedRef.current) return;
    pausedRef.current = paused;
    if (paused) onPause?.(id);
    else onResume?.(id);
  }, [id, paused, persistent, onPause, onResume]);

  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget;
    if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
      setFocused(false);
    }
  };

  return (
    <div
      className={`${styles.toast} liquid-glass-float liquid-glass-sampling`}
      data-testid="notification"
      data-tone={type === "error" ? "danger" : type}
      data-persistent={persistent ? "true" : "false"}
      data-notification-id={id}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={handleBlur}
    >
      <Icon name={iconMap[type]} size="sm" className={styles.icon} aria-hidden="true" />
      <span className={styles.message} role={type === "error" ? "alert" : "status"}>{message}</span>
      <button
        type="button"
        aria-label={closeLabel}
        className={`${styles.close} liquid-glass-ghost-button`}
        onClick={() => onClose(id)}
      >
        <Icon name="close" size="sm" />
      </button>
    </div>
  );
}

import { invoke } from "@tauri-apps/api/core";

const lastReported = new Map<string, number>();
const DEDUPE_WINDOW_MS = 5_000;
const MAX_DETAIL_CHARS = 4_000;

/**
 * Technical description for the System Log / crash diagnostics bridge.
 *
 * AppError envelopes intentionally keep the user-facing sentence in the frontend i18n
 * catalog, so diagnostics must serialize the stable `code`, its non-secret `params` and the
 * technical `detail`. Previously an envelope object went through `String(error)` and the log
 * only said `[object Object]`, which hid the actual failure from support logs.
 */
export function formatDiagnosticError(error: unknown): string {
  if (error && typeof error === "object") {
    const envelope = error as { code?: unknown; params?: unknown; detail?: unknown };
    if (typeof envelope.code === "string" && envelope.code.length > 0) {
      const parts = [envelope.code];
      if (envelope.params && typeof envelope.params === "object" && Object.keys(envelope.params).length > 0) {
        try {
          parts.push(JSON.stringify(envelope.params));
        } catch {
          // Circular params are not expected from AppError; keep the code/detail and move on.
        }
      }
      if (typeof envelope.detail === "string" && envelope.detail.trim()) parts.push(envelope.detail.trim());
      return parts.join(" | ").slice(0, MAX_DETAIL_CHARS);
    }
  }
  if (error instanceof Error) {
    const stack = error.stack?.trim();
    return (stack || error.message || error.name).slice(0, MAX_DETAIL_CHARS);
  }
  if (error && typeof error === "object") {
    try {
      return JSON.stringify(error).slice(0, MAX_DETAIL_CHARS);
    } catch {
      // Fall through to the primitive conversion for exotic objects.
    }
  }
  return String(error).slice(0, MAX_DETAIL_CHARS);
}

export function reportFrontendError(
  source: string,
  error: unknown,
  context?: string
): void {
  const detail = formatDiagnosticError(error);
  const signature = source + "|" + detail.slice(0, 256);
  const now = Date.now();
  const previous = lastReported.get(signature) ?? 0;
  if (now - previous < DEDUPE_WINDOW_MS) return;
  lastReported.set(signature, now);

  const pieces = ["frontend_runtime_error source=" + source];
  if (context) pieces.push("context=" + context.slice(0, 512));
  pieces.push(detail);

  void invoke("log_event", {
    level: "ERROR",
    message: pieces.join(" | "),
  }).catch(() => {
    // Logging failures must not recursively create another frontend runtime error.
  });
}

export function installFrontendRuntimeDiagnostics(): () => void {
  const onError = (event: ErrorEvent) => {
    reportFrontendError(
      "window.error",
      event.error ?? event.message,
      event.filename || undefined
    );
  };
  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    reportFrontendError("unhandledrejection", event.reason);
  };

  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onUnhandledRejection);
  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onUnhandledRejection);
  };
}

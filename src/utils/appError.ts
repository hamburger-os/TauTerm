import i18n from "../i18n";

/**
 * The single IPC error envelope produced by Rust `AppError` (see src-tauri/src/app_error.rs).
 *
 * `code` is stable; `params` are interpolated into the localized sentence; `detail` is technical
 * context and is never the primary message shown to the user. Older commands that still reject
 * with a string are normalised to `unknown`.
 */
export interface AppErrorEnvelope {
  code: string;
  params?: Record<string, string>;
  detail?: string;
}

export function toAppError(error: unknown): AppErrorEnvelope {
  if (error && typeof error === "object" && "code" in error) {
    const candidate = error as { code?: unknown; params?: unknown; detail?: unknown };
    const params: Record<string, string> = {};
    if (candidate.params && typeof candidate.params === "object" && !Array.isArray(candidate.params)) {
      for (const [key, value] of Object.entries(candidate.params as Record<string, unknown>)) {
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          params[key] = String(value);
        }
      }
    }
    return {
      code: typeof candidate.code === "string" && candidate.code ? candidate.code : "unknown",
      params: Object.keys(params).length > 0 ? params : undefined,
      detail: typeof candidate.detail === "string" ? candidate.detail : undefined,
    };
  }
  if (error instanceof Error) return { code: "unknown", detail: error.message };
  return { code: "unknown", detail: String(error) };
}

/**
 * Localized user-facing sentence for an error envelope (falls back to the generic sentence).
 *
 * Only the sentence owned by the frontend i18n catalog is returned: backend `detail` is technical
 * context and must not leak into the primary message. Use `appErrorDetail` for a tooltip/log line.
 */
export function formatAppError(error: unknown): string {
  const { code, params } = toAppError(error);
  const key = `appErrors.${code}`;
  const fallback = i18n.t("appErrors.unknown");
  if (!i18n.exists(key)) return fallback;
  const message = i18n.t(key, {
    ...(params ?? {}),
    defaultValue: fallback,
  });
  return typeof message === "string" ? message : String(message);
}

/** Technical context for tooltips/logs; never use it as the primary user-facing message. */
export function appErrorDetail(error: unknown): string | undefined {
  const { detail } = toAppError(error);
  return detail ? detail.slice(0, 300) : undefined;
}

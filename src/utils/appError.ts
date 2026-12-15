import i18n from "../i18n";

/**
 * The single IPC error envelope produced by Rust `AppError` (see src-tauri/src/app_error.rs).
 *
 * `code` is stable; `detail` is technical context and is never the primary message shown to the
 * user. Older commands that still reject with a string are normalised to `unknown`.
 */
export interface AppErrorEnvelope {
  code: string;
  detail?: string;
}

export function toAppError(error: unknown): AppErrorEnvelope {
  if (error && typeof error === "object" && "code" in error) {
    const candidate = error as { code?: unknown; detail?: unknown };
    return {
      code: typeof candidate.code === "string" && candidate.code ? candidate.code : "unknown",
      detail: typeof candidate.detail === "string" ? candidate.detail : undefined,
    };
  }
  if (error instanceof Error) return { code: "unknown", detail: error.message };
  return { code: "unknown", detail: String(error) };
}

/** Localized user-facing sentence for an error envelope (falls back to the generic sentence). */
export function formatAppError(error: unknown): string {
  const { code, detail } = toAppError(error);
  const message = i18n.t(`appErrors.${code}`, {
    defaultValue: i18n.t("appErrors.unknown"),
  });
  const text = typeof message === "string" ? message : String(message);
  return detail ? `${text} (${detail.slice(0, 160)})` : text;
}

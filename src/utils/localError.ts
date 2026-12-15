/**
 * Frontend-authored failure envelopes.
 *
 * Validation and frontend-only guards that must explain themselves to the user throw/record an
 * envelope with a stable `code` instead of a localized (or, worse, English-only) message. The code
 * lives in the `appErrors.*` catalog next to the backend codes, so `formatAppError` renders it in
 * the active language and the contract check can verify every `ui_*` code has copy in both locales.
 *
 * This module is dependency-free on purpose: pure validation modules (for example
 * `SendBar/assetValidation.ts`) are imported directly by Node contract tests where the i18n/DOM
 * runtime is unavailable.
 */
export interface FrontendAppError {
  readonly code: string;
  readonly params?: Record<string, string>;
  readonly detail?: string;
}

/**
 * Build a frontend-authored error envelope.
 *
 * Use `ui_*` codes so they can never collide with backend `AppError` codes. `detail` is technical
 * context for logs only, never the primary message.
 */
export function frontendError(
  code: `ui_${string}`,
  params?: Record<string, string>,
  detail?: string,
): FrontendAppError {
  return {
    code,
    ...(params && Object.keys(params).length > 0 ? { params } : {}),
    ...(detail ? { detail } : {}),
  };
}

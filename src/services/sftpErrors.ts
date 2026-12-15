/**
 * SFTP 错误契约（与 Rust `AppError` 及 `SftpErrorCode` 对齐）。
 *
 * - 命令拒绝：统一为 `AppError { code, params?, detail }`，SFTP 的 code 带 `sftp_` 前缀
 *   （例如 `sftp_not_found`）。展示一律走 `sftpErrorMessage`，按 code 取前端本地化文案；
 *   `code` 只用于区分重试、失效、不可用等语义（`sftpErrorCode` 归一化为无前缀类别）。
 * - 解析结果字段 `resolution_error_code`：后端仍直接返回无前缀的 `SftpErrorCode` 字符串。
 * - 传输事件（`file-transfer:*`）目前仍携带后端原始 `error` 字符串；`startFileTransferAndWait`
 *   会把它包成普通 `Error`。在事件契约迁移为 `AppError` 之前，这里保留该文本，属于
 *   「待迁移的原始错误出口」（见 docs/modules/UI_FOUNDATION.md）。
 */
import { formatAppError, toAppError } from "../utils/appError";

/** 前端可判别的 SFTP 错误类别（与 Rust `SftpErrorCode` 的 snake_case 序列化一致）。 */
export type SftpErrorCode =
  | "not_found"
  | "permission_denied"
  | "conflict"
  | "closed"
  | "timeout"
  | "unsupported"
  | "invalid_target"
  | "rejected"
  | "limit_exceeded"
  | "io"
  | "protocol";

const SFTP_ERROR_CODES: ReadonlySet<string> = new Set([
  "not_found",
  "permission_denied",
  "conflict",
  "closed",
  "timeout",
  "unsupported",
  "invalid_target",
  "rejected",
  "limit_exceeded",
  "io",
  "protocol",
]);

/**
 * 把 SFTP 命令拒绝值归一化为语义类别；非 SFTP（或本地前端）错误返回 null。
 *
 * 只有 `sftp_*` AppError code 会被识别；旧式纯文本错误不再靠文案猜类别。
 */
export function sftpErrorCode(value: unknown): SftpErrorCode | null {
  if (typeof value !== "object" || value === null || !("code" in value)) return null;
  const { code } = toAppError(value);
  if (!code.startsWith("sftp_")) return null;
  const semantic = code.slice("sftp_".length);
  return SFTP_ERROR_CODES.has(semantic) ? (semantic as SftpErrorCode) : null;
}

/**
 * 把 SFTP/远程文档失败转换为用户可见文本。
 *
 * AppError 信封（含前端校验/解码 `ui_*` 信封）按 code 取本地化文案；普通 `Error` 只可能来自
 * 文件传输事件的原始 `error` 字段，事件迁移前保持原样显示（见文件头说明）。
 */
export function sftpErrorMessage(value: unknown): string {
  if (value instanceof Error) return value.message;
  return formatAppError(value);
}

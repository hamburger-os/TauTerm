import { invoke } from "@tauri-apps/api/core";
import type {
  FileTransferReceiveRequest,
  FileTransferSendRequest,
  TransferDirection,
  TransferStartAck,
} from "../types/transfer";

export type TransferRequest = FileTransferSendRequest | FileTransferReceiveRequest;

function commandFor(direction: TransferDirection): "file_transfer_send" | "file_transfer_receive" {
  return direction === "send" ? "file_transfer_send" : "file_transfer_receive";
}

/**
 * 协议无关的传输启动入口。
 *
 * 后端命令只负责校验/注册任务并返回 transfer_id；任务终态统一由
 * file-transfer:finished 事件表达。调用方不应从 invoke resolve 推断“传输完成”。
 */
export async function startFileTransfer(
  direction: TransferDirection,
  request: TransferRequest,
): Promise<TransferStartAck> {
  return invoke<TransferStartAck>(commandFor(direction), { request });
}

/** 精确取消某个 transfer_id，避免迟到 UI 操作误伤同 Session 的后续任务。 */
export async function cancelFileTransfer(
  sessionId: string,
  transferId: string,
): Promise<void> {
  await invoke("file_transfer_cancel", { sessionId, transferId });
}

import { useState, useEffect, useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { formatAppError } from "../utils/appError";
import { reportFrontendError } from "../utils/runtimeDiagnostics";

/**
 * 虚拟串口后端状态管理。
 *
 * UI 只消费能力状态与“确认属于 TauTerm 且当前无活跃 owner”的 orphan 数量；
 * 不根据系统中存在多少 com0com 端口自行推断残留资源。
 *
 * 失败不再只写 console：结构化错误（AppError code）被翻译成用户可见的一句话并暴露为
 * `actionError`，状态栏用它替换点不动的“修复”按钮。
 */
export function useCom0comStatus() {
  const [driverMissing, setDriverMissing] = useState(false);
  const [driverInstalling, setDriverInstalling] = useState(false);
  const [cleaningPorts, setCleaningPorts] = useState(false);
  const [orphanCount, setOrphanCount] = useState(0);
  const [actionError, setActionError] = useState<string | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);

  const checkDriverStatus = useCallback(async () => {
    try {
      const status = await invoke<{
        files_present: boolean;
        driver_installed: boolean;
        orphan_count: number;
      }>("check_virtual_port_driver");
      setDriverMissing(status.files_present && !status.driver_installed);
      setOrphanCount(status.orphan_count ?? 0);
      setProbeError(null);
    } catch (error) {
      // A failing status probe is no longer silent: the status bar shows it instead of
      // pretending the capability is simply absent.
      setProbeError(formatAppError(error));
      reportFrontendError("vport.status", error);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const unlistenPromise = listen<{ reason: string; can_install: boolean }>(
      "com0com-driver-missing",
      () => {
        if (!cancelled) setDriverMissing(true);
      }
    );
    return () => {
      cancelled = true;
      unlistenPromise.then(fn => fn());
    };
  }, []);

  // 端点资源的 owner 变化发生在会话断开生命周期中；事件后重新读取后端真相，
  // 不在前端猜测“应该减一/清零”。
  useEffect(() => {
    let cancelled = false;
    const unlistenPromise = listen("session-disconnected", () => {
      if (!cancelled) void checkDriverStatus();
    });
    return () => {
      cancelled = true;
      unlistenPromise.then(fn => fn());
    };
  }, [checkDriverStatus]);

  useEffect(() => {
    void checkDriverStatus();
  }, [checkDriverStatus]);

  const handleRetryVPort = useCallback(async () => {
    setDriverInstalling(true);
    setActionError(null);
    try {
      await invoke<string>("install_virtual_port_driver");
      setActionError(null);
    } catch (error) {
      setActionError(formatAppError(error));
      reportFrontendError("vport.install", error);
    } finally {
      setDriverInstalling(false);
      await checkDriverStatus();
    }
  }, [checkDriverStatus]);

  const handleCleanupVPorts = useCallback(async () => {
    setCleaningPorts(true);
    setActionError(null);
    try {
      const result = await invoke<{ cleaned: number }>("cleanup_virtual_ports");
      setOrphanCount(previous => Math.max(0, previous - result.cleaned));
      setActionError(null);
    } catch (error) {
      setActionError(formatAppError(error));
      reportFrontendError("vport.cleanup", error);
    } finally {
      setCleaningPorts(false);
      await checkDriverStatus();
    }
  }, [checkDriverStatus]);

  return {
    driverMissing,
    driverInstalling,
    cleaningPorts,
    orphanCount,
    // A successful follow-up status probe must not erase the failure of the action that just
    // ran. The action error takes precedence until the next action starts; probe failures remain
    // visible on their own.
    actionError: actionError ?? probeError,
    handleRetryVPort,
    handleCleanupVPorts,
  };
}

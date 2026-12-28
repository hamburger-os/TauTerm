import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { formatAppError } from "../../utils/appError";
import type { CaptureResult } from "./model";

export function useOfflineCapture(
  sessionId: string,
  runtimeId: string | null | undefined,
  capture: RefObject<string | null>,
  running: RefObject<boolean>,
  setError: (error: string | null) => void,
) {
  const [opening, setOpening] = useState(false);
  const request = useRef<object | null>(null);
  useLayoutEffect(() => {
    setOpening(false);
    return () => { request.current = null; };
  }, [sessionId, runtimeId]);

  async function openOffline(
    options: { pdPorts: number[]; mdPorts: number[]; expectedCycles: Record<string, number> },
    adopt: (result: CaptureResult) => Promise<void>,
    releasePrevious?: () => Promise<void>,
  ) {
    if (request.current || running.current) return;
    const token = {};
    const previous = capture.current;
    request.current = token;
    const current = () => request.current === token && !running.current && capture.current === previous;
    setOpening(true);
    setError(null);
    try {
      const result = await invoke<CaptureResult | null>("trdp_open_capture", options);
      if (!result) return;
      // The new handle belongs to this request until the view takes ownership.
      let accepted = false;
      try {
        if (!current()) return;
        if (releasePrevious) await releasePrevious();
        if (!current()) return;
        accepted = true;
        await adopt(result);
      } finally {
        if (!accepted) await invoke("trdp_release_capture", { captureId: result.capture_id });
      }
    } catch (cause) {
      if (request.current === token) setError(formatAppError(cause));
    } finally {
      if (request.current === token) {
        request.current = null;
        setOpening(false);
      }
    }
  }

  return { opening, openOffline };
}

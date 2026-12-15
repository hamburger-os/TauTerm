import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useSession } from "../../context/SessionContext";
import { toAppError, type AppErrorEnvelope } from "../../utils/appError";

type RunPhase = "idle" | "starting" | "running" | "stopping";
type RunResult = "completed" | "failed" | "cancelled" | "disconnected";

interface RunEvent {
  sessionId: string;
  runId: string;
  status: "running" | RunResult;
  /** Failure envelope (`script_run_failed`); null for running/completed/cancelled/disconnected. */
  error?: AppErrorEnvelope | null;
}

export function useScriptRun(
  sessionId: string,
  onPhase: (phase: RunPhase) => void,
  onError: (error: AppErrorEnvelope) => void,
) {
  const { getSessionRuntimeId } = useSession();
  const connection = useRef<string | null>(null);
  const [phase, setPhase] = useState<RunPhase>("idle");
  const [result, setResult] = useState<RunResult | null>(null);
  const phaseRef = useRef<RunPhase>("idle");
  const runId = useRef<string | null>(null);
  const submitted = useRef(false);
  const callbacks = useRef({ onPhase, onError });
  callbacks.current = { onPhase, onError };

  function update(next: RunPhase) {
    phaseRef.current = next;
    setPhase(next);
    callbacks.current.onPhase(next);
  }

  const listener = useRef<Promise<unknown> | null>(null);
  useEffect(() => {
    const unsubscribe = listen<RunEvent>("script-run-state", ({ payload }) => {
      if (payload.sessionId !== sessionId || payload.runId !== runId.current) return;
      if (payload.status === "running") {
        if (phaseRef.current === "starting") update("running");
        return;
      }
      runId.current = null;
      setResult(payload.status);
      update("idle");
      if (payload.error) callbacks.current.onError(payload.error);
    });
    void unsubscribe.catch(() => undefined);
    listener.current = unsubscribe;

    const disconnect = listen<{ session_id: string; runtime_id: string }>("session-disconnected", ({ payload }) => {
      if (payload.session_id !== sessionId || payload.runtime_id !== connection.current || !runId.current) return;
      runId.current = null;
      setResult("disconnected");
      update("idle");
    });
    return () => {
      listener.current = null;
      const pending = runId.current;
      runId.current = null;
      if (pending) void invoke("stop_script_engine", { sessionId, runId: pending }).catch(() => undefined);
      void unsubscribe.then(fn => fn()).catch(() => undefined);
      void disconnect.then(fn => fn()).catch(() => undefined);
    };
  }, [sessionId]);

  async function start(prepare: () => string | Promise<string>) {
    const runtimeId = getSessionRuntimeId(sessionId);
    if (!runtimeId || runId.current || !listener.current) return;
    connection.current = runtimeId;
    const id = crypto.randomUUID();
    runId.current = id;
    submitted.current = false;
    setResult(null);
    update("starting");
    try {
      await listener.current;
      if (runId.current !== id) return;
      const code = await prepare();
      if (runId.current !== id) return;
      submitted.current = true;
      await invoke("start_script_engine", { sessionId, runtimeId, runId: id, code });
      if (runId.current !== id || phaseRef.current === "stopping") {
        void invoke("stop_script_engine", { sessionId, runId: id }).catch(() => undefined);
      }
    } catch (error) {
      if (runId.current !== id) return;
      runId.current = null;
      setResult("failed");
      update("idle");
      callbacks.current.onError(toAppError(error));
    }
  }

  async function stop() {
    const id = runId.current;
    if (!id || phaseRef.current === "stopping") return;
    if (!submitted.current) {
      runId.current = null;
      setResult("cancelled");
      update("idle");
      return;
    }
    const previous = phaseRef.current;
    update("stopping");
    try {
      await invoke("stop_script_engine", { sessionId, runId: id });
    } catch (error) {
      if (runId.current !== id) return;
      update(previous);
      callbacks.current.onError(toAppError(error));
    }
  }

  return { phase, result, start, stop };
}

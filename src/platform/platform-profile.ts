import { invoke } from "@tauri-apps/api/core";

/**
 * Host platform profile, produced by `src-tauri/src/platform_profile.rs`.
 *
 * This is the only platform/capability source for the frontend. Do not sniff
 * `navigator.platform`, `userAgentData` or `userAgent` to decide behaviour — the
 * profile is computed in Rust from the support matrix plus real probes.
 */
export interface WebViewInfo {
  kind: string;
  version: string | null;
  source: string;
  minVersion: string;
}

export interface CapabilityInfo {
  id: string;
  available: boolean;
  requires: string;
}

export interface PlatformProfile {
  os: "windows" | "linux" | "macos" | string;
  arch: string;
  osVersion: string | null;
  osSupported: boolean;
  osSupportNote: string | null;
  webview: WebViewInfo;
  webviewSupported: boolean | null;
  webviewSupportNote: string | null;
  matrixId: string;
  matrixLabel: string;
  capabilities: CapabilityInfo[];
}

export async function loadPlatformProfile(): Promise<PlatformProfile> {
  return invoke<PlatformProfile>("get_platform_profile");
}

/** Fail-closed capability lookup: unknown ids are unavailable. */
export function capabilityAvailable(
  profile: PlatformProfile | null | undefined,
  id: string,
): boolean {
  return profile?.capabilities.find((entry) => entry.id === id)?.available === true;
}

/** Whether the window needs in-app (self-drawn) minimize/maximize/close controls. */
export function needsCustomWindowControls(profile: PlatformProfile | null | undefined): boolean {
  // macOS keeps native window decorations, so the system provides the traffic lights. Every
  // other case keeps the self-drawn controls: the Windows/Linux window is frameless, and the
  // profile arrives asynchronously (or may fail to load), so "unknown" must not remove the only
  // way to close or minimize the window.
  return profile?.os !== "macos";
}

import { createContext, useContext } from "react";
import type { PlatformProfile } from "../platform/platform-profile";
import type { StartupHealth } from "../platform/startup-health";

export const PlatformContext = createContext<PlatformProfile | null>(null);
export const StartupHealthContext = createContext<StartupHealth | null>(null);

export function usePlatform(): PlatformProfile | null {
  return useContext(PlatformContext);
}

export function useStartupHealth(): StartupHealth | null {
  return useContext(StartupHealthContext);
}

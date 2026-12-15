import { useEffect, useState, type ReactNode } from "react";
import { loadPlatformProfile, type PlatformProfile } from "../platform/platform-profile";
import { loadStartupHealth, type StartupHealth } from "../platform/startup-health";
import { reportFrontendError } from "../utils/runtimeDiagnostics";
import StartupHealthBanner from "../components/common/StartupHealthBanner";
import { PlatformContext, StartupHealthContext } from "./platform-context";

/**
 * Loads the Rust-owned platform profile and startup health once and exposes them to the tree.
 *
 * `null` means "not loaded yet" (or the load failed); consumers must treat an
 * unknown platform as unable to claim platform-specific behaviour.
 */
export function PlatformProvider({ children }: { children: ReactNode }) {
  const [profile, setProfile] = useState<PlatformProfile | null>(null);
  const [health, setHealth] = useState<StartupHealth | null>(null);

  useEffect(() => {
    let cancelled = false;
    loadPlatformProfile()
      .then((loaded) => {
        if (!cancelled) setProfile(loaded);
      })
      .catch((error) => {
        // Logged through the single runtime diagnostics path; the UI stays in the
        // conservative "controls unknown" state rather than guessing from the UA.
        reportFrontendError("platform-profile", error);
      });
    loadStartupHealth()
      .then((loaded) => {
        if (!cancelled) setHealth(loaded);
      })
      .catch((error) => {
        reportFrontendError("startup-health", error);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <PlatformContext.Provider value={profile}>
      <StartupHealthContext.Provider value={health}>
        {children}
        <StartupHealthBanner />
      </StartupHealthContext.Provider>
    </PlatformContext.Provider>
  );
}

import { lazy, Suspense, useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import RightSidebarPanel from "../../components/RightSidebar/RightSidebarPanel";
import { useUsageHolder } from "../../hooks/useUsageHolder";

const FileManagerPanel = lazy(() => import("../../components/FileManager/FileManagerPanel"));
const JournaldViewerPanel = lazy(() => import("../../components/JournaldViewer/JournaldViewerPanel"));

export function SshFileManagerSidebarPanel({
  sessionId,
  isConnected,
}: {
  sessionId: string;
  isConnected: boolean;
}) {
  const { t } = useTranslation();
  // Only an expanded SFTP browser (in the active tab/runtime; the right sidebar unmounts when
  // hidden) is a non-terminal user. A collapsed panel must not pin the root after its last
  // terminal closes. The default-expanded panel counts as an open browser view.
  const [browserExpanded, setBrowserExpanded] = useState(true);
  useUsageHolder(sessionId, isConnected && browserExpanded, "sftp_browser");
  const onContextMenu = useCallback((event: React.MouseEvent) => {
    event.preventDefault();
    window.dispatchEvent(new CustomEvent("tauterm:filemanager-blank-context", {
      detail: { clientX: event.clientX, clientY: event.clientY, sessionId },
    }));
  }, [sessionId]);

  return (
    <RightSidebarPanel
      title={t("fileManager.title")}
      defaultExpanded={true}
      onContextMenu={onContextMenu}
      onExpandedChange={setBrowserExpanded}
    >
      <Suspense fallback={null}>
        <FileManagerPanel sessionId={sessionId} isConnected={isConnected} />
      </Suspense>
    </RightSidebarPanel>
  );
}

export function SshJournaldSidebarPanel({
  sessionId,
  isConnected,
}: {
  sessionId: string;
  isConnected: boolean;
}) {
  return (
    <Suspense fallback={null}>
      <JournaldViewerPanel sessionId={sessionId} isConnected={isConnected} />
    </Suspense>
  );
}

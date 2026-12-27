/**
 * 主内容区调度器。
 *
 * Pane 决定多个 Session Content 的摆放，selected Pane 继续通过
 * SessionContext.activeTabId 驱动 SendBar / RightSidebar。
 * SplitLayoutContext 会在本地保存最后一次 Workspace 布局，并在下次启动时恢复；
 * Session 连接本身不会自动恢复。
 */
import SplitView from "./Layout/SplitView";
import { useSplitLayout } from "../context/SplitLayoutContext";
import { useToast } from "../context/ToastContext";
import { useTranslation } from "react-i18next";
import { useState } from "react";
import { formatAppError } from "../utils/appError";

interface TabContentDispatcherProps {
  onEditAsset?: (assetId: string) => void;
  onSaveInstanceAs?: (sessionId: string) => void;
  onRequestDeleteAssets?: (assetIds: string[]) => void;
}

export default function TabContentDispatcher({ onEditAsset, onSaveInstanceAs, onRequestDeleteAssets }: TabContentDispatcherProps) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const {
    state,
    paneRects,
    dividers,
    paneCount,
    selectPane,
    splitPane,
    clearPane,
    closePane,
    resizeSplit,
    openAsset,
    moveViewToPane,
    workspaceLayoutInvalid,
    resetInvalidWorkspaceLayout,
  } = useSplitLayout();
  const [resettingLayout, setResettingLayout] = useState(false);

  const handleResetLayout = async () => {
    if (resettingLayout) return;
    setResettingLayout(true);
    try {
      await resetInvalidWorkspaceLayout();
      showToast("success", t("session.workspaceLayoutResetSuccess"));
    } catch (error) {
      showToast("error", t("session.workspaceLayoutResetFailed", { error: formatAppError(error) }));
    } finally {
      setResettingLayout(false);
    }
  };

  return (
    <SplitView
      layout={state}
      paneRects={paneRects}
      dividers={dividers}
      paneCount={paneCount}
      onSelectPane={selectPane}
      onSplitPane={splitPane}
      onClearPane={clearPane}
      onClosePane={closePane}
      onResizeSplit={resizeSplit}
      onEditAsset={onEditAsset}
      onSaveInstanceAs={onSaveInstanceAs}
      onRequestDeleteAssets={onRequestDeleteAssets}
      layoutRecoveryNeeded={workspaceLayoutInvalid}
      layoutRecoveryBusy={resettingLayout}
      onResetInvalidLayout={() => { void handleResetLayout(); }}
      onDropAssetsOnPane={(assetIds, paneId) => {
        const [first, ...rest] = assetIds;
        if (!first) return;
        void openAsset(first, { paneId });
        if (rest.length > 0) showToast("info", t("dnd.onlyFirstOpened", { count: rest.length }));
      }}
      onMoveViewToPane={(viewId, paneId) => {
        if (!moveViewToPane(viewId, paneId)) showToast("warning", t("dnd.moveFailed"));
      }}
    />
  );
}

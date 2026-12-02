import { useState, useCallback } from "react";
import type { TabInfo } from "../context/SessionContext";

export interface ContextMenuPosition {
  x: number;
  y: number;
}

export interface ContextMenuState extends ContextMenuPosition {
  visible: boolean;
  session: TabInfo | null;
  /** 插件贡献的 Session 树后台实体；公共菜单层只保留不透明标识。 */
  extension?: { parentSessionId: string; childId: string } | null;
}

export function useContextMenu() {
  const [menu, setMenu] = useState<ContextMenuState>({
    x: 0,
    y: 0,
    visible: false,
    session: null,
    extension: null,
  });

  const openMenu = useCallback((
    position: ContextMenuPosition,
    session: TabInfo,
    extensionChildId?: string,
  ) => {
    setMenu({
      ...position,
      visible: true,
      session,
      extension: extensionChildId === undefined
        ? null
        : { parentSessionId: session.id, childId: extensionChildId },
    });
  }, []);

  const closeMenu = useCallback(() => {
    setMenu(prev => ({ ...prev, visible: false }));
  }, []);

  return { menu, openMenu, closeMenu };
}

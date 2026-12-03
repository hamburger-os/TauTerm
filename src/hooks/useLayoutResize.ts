import { useCallback, useLayoutEffect, useRef } from "react";

type FinishResize = (commit: boolean) => void;
export type StartLayoutResize = (onMove: (event: MouseEvent) => void, onFinish: FinishResize) => void;
let activeResize: FinishResize | undefined;

/** Each handle owns its drag. The active drag controls document-wide presentation. */
export function useLayoutResize(cursor: "col-resize" | "row-resize"): StartLayoutResize {
  const ownedResize = useRef<FinishResize>();

  useLayoutEffect(() => () => ownedResize.current?.(false), []);

  return useCallback<StartLayoutResize>((onMove, onFinish) => {
    activeResize?.(true);
    const root = document.documentElement;

    function finish(commit: boolean) {
      document.removeEventListener("mousemove", onMove, true);
      document.removeEventListener("mouseup", onMouseUp, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("keydown", onKeyDown, true);
      delete root.dataset.layoutResize;
      ownedResize.current = undefined;
      activeResize = undefined;
      onFinish(commit);
    }

    function onMouseUp(event: MouseEvent) {
      if (event.button === 0) finish(true);
    }

    function onBlur() {
      finish(true);
    }

    function onKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      finish(true);
    }

    ownedResize.current = finish;
    activeResize = finish;
    root.dataset.layoutResize = cursor;
    document.addEventListener("mousemove", onMove, true);
    document.addEventListener("mouseup", onMouseUp, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("keydown", onKeyDown, true);
  }, [cursor]);
}

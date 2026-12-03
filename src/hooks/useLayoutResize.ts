import { useCallback, useEffect, useRef } from "react";

type FinishResize = (commit: boolean) => void;
let activeResize: FinishResize | undefined;

/** One mouse resize owns the document cursor and decoration pause, including portals. */
export function useLayoutResize() {
  const ownedResize = useRef<FinishResize>();

  useEffect(() => () => ownedResize.current?.(false), []);

  return useCallback((
    cursor: "col-resize" | "row-resize",
    onMove: (event: MouseEvent) => void,
    onFinish: FinishResize,
  ) => {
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
  }, []);
}

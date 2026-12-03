import { useState, useCallback } from "react";
import { motion } from "framer-motion";
import { useLayoutResize, type StartLayoutResize } from "../../hooks/useLayoutResize";
import styles from "./ResizeHandle.module.css";

interface ResizeHandleProps {
  direction: "horizontal" | "vertical";
  active: boolean;
  onMouseDown: (event: React.MouseEvent, startResize: StartLayoutResize) => void;
  className?: string;
  testId?: string;
}

/**
 * 可拖拽分割线组件
 *
 * 鼠标接近 10px 范围时显示发光效果和胶囊图标。
 */
export default function ResizeHandle({ direction, active, onMouseDown, className, testId }: ResizeHandleProps) {
  const [isNear, setIsNear] = useState(false);

  const isHorizontal = direction === "horizontal";
  const startResize = useLayoutResize(isHorizontal ? "col-resize" : "row-resize");

  const handleMouseMove = useCallback((e: React.MouseEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const distance = isHorizontal
      ? Math.min(
          Math.abs(e.clientX - rect.left),
          Math.abs(e.clientX - rect.right)
        )
      : Math.min(
          Math.abs(e.clientY - rect.top),
          Math.abs(e.clientY - rect.bottom)
        );
    setIsNear(distance < 20);
  }, [isHorizontal]);

  const handleMouseLeave = useCallback(() => {
    setIsNear(false);
  }, []);

  return (
    <div
      className={`${styles.handle} ${isHorizontal ? styles.horizontal : styles.vertical} ${className || ""}`}
      data-testid={testId}
      onMouseMove={handleMouseMove}
      onMouseLeave={handleMouseLeave}
      onMouseDown={event => onMouseDown(event, startResize)}
    >
      <motion.div
        className={styles.glow}
        animate={{
          opacity: isNear || active ? 1 : 0,
          scaleX: active ? 1.05 : 1,
          scaleY: active ? 1.05 : 1,
        }}
        transition={{ duration: 0.2 }}
      />
    </div>
  );
}

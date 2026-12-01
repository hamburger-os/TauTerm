/**
 * 面包屑导航组件
 *
 * 可点击的路径段，用于文件管理器目录导航。
 */
import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import styles from "./BreadcrumbNav.module.css";

interface BreadcrumbSegments {
  name: string;
  path: string;
}

interface BreadcrumbNavProps {
  segments: BreadcrumbSegments[];
  onNavigate: (path: string) => void;
}

export default function BreadcrumbNav({ segments, onNavigate }: BreadcrumbNavProps) {
  const { t } = useTranslation();
  const navRef = useRef<HTMLElement>(null);
  const currentPath = segments[segments.length - 1]?.path;

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (nav) nav.scrollLeft = nav.scrollWidth;
  }, [currentPath]);

  return (
    <nav ref={navRef} className={styles.breadcrumb} aria-label={t("fileManager.path")} title={currentPath}>
      {segments.map((seg, i) => {
        const current = i === segments.length - 1;
        return (
          <span key={seg.path} className={styles.segmentWrapper}>
            {i > 0 && segments[i - 1].name !== "/" && <span aria-hidden="true" className={styles.separator}>/</span>}
            {current ? (
              <span className={styles.current} aria-current="page">
                {seg.name}
              </span>
            ) : (
              <button
                type="button"
                className={styles.segment}
                onClick={() => onNavigate(seg.path)}
              >
                {seg.name}
              </button>
            )}
          </span>
        );
      })}
    </nav>
  );
}

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { useTranslation } from "react-i18next";
import "@xterm/xterm/css/xterm.css";
import { useTheme } from "../../context/ThemeContext";
import { useToast } from "../../context/ToastContext";
import { shortcutRegistry } from "../../shortcuts/registry";
import { copyToClipboard, readClipboardText } from "../../utils/clipboard";
import { appErrorDetail } from "../../utils/appError";
import { analyzeTerminalPaste } from "../../utils/terminalClipboard";
import {
  beginStallWatch,
  noteStallProgress,
  stallExpired,
  utf8ByteLength,
} from "../../core/terminal-backlog";
import ContextMenu from "../common/ContextMenu";
import type { ContextMenuItem } from "../common/ContextMenu";
import GlassButton from "../common/GlassButton";
import type { ContextMenuState } from "../../hooks/useContextMenu";
import { reportFrontendError } from "../../utils/runtimeDiagnostics";
import ScrollToBottomButton from "./ScrollToBottomButton";
import SearchBar from "./SearchBar";
import HighlightManagerDialog from "./HighlightManagerDialog";
import { useTerminalHighlights } from "./useTerminalHighlights";
import PasteSafetyDialog from "./PasteSafetyDialog";
import { mountXtermHost, type XtermHostLifecycle } from "./xtermHostLifecycle";
import {
  releaseActiveTerminalCommandTarget,
  setActiveTerminalCommandTarget,
  type TerminalCommandTarget,
} from "./terminalCommandTarget";
import {
  focusTerminalOnActivation,
  restoreTerminalFocus as restoreFocusToTerminal,
} from "./terminalFocus";
import { createTerminalOptions, createTerminalTheme } from "./terminalTheme";
import { planIntegerCellHeight } from "../../core/terminal-cell-grid";
import {
  clearTerminalSurface,
  IDLE_TERMINAL_PRESENTATION,
  isSameTerminalPresentation,
  readTerminalPresentation,
  resetTerminalSurface,
  type TerminalPresentation,
} from "../../core/terminal-presentation";
import {
  DOM_TERMINAL_RENDERER,
  describeRendererFailure,
  shouldUseWebglRenderer,
  warnRendererFallback,
  type TerminalRendererKind,
  type TerminalRendererPolicy,
} from "../../core/terminal-renderer";
import styles from "./terminalSurface.module.css";

/** 视口底部容差行数：视口底边与缓冲区底部的间距小于此值即视为"在底部" */
const SCROLL_BOTTOM_TOLERANCE = 5;

/**
 * 判定间隔：只在有未解析字节时才会被安排，空闲终端不产生轮询。
 *
 * xterm 的 WriteBuffer 只有一个消费者：`_innerWrite()` 同步抛异常后不会重排，
 * 之后的 `write()` 因为队列非空也不会再调度——解析循环就此永久停摆，屏幕定格，
 * 而 PTY 仍在运行（v0.6.11 的 vim 冻结就是这个形态）。宽限的计算与冻结规则
 * 属于 `src/core/terminal-backlog.ts`（`beginStallWatch` / `noteStallProgress` /
 * `stallExpired`），本组件只提供时间与积压量。
 */
const PIPELINE_STALL_CHECK_MS = 500;

/**
 * 数据源适配器：终端 surface 只负责呈现，字节从哪来、往哪去由调用方提供。
 *
 * - `input`：xterm 解析出的输入（键盘、粘贴、终端响应）交给宿主；
 * - `attach`：宿主在此注册输出写入函数，并在挂载时回放自己已有的缓存；
 *   返回的函数在 surface 销毁时调用，宿主必须在这里停止向该实例写入。
 *
 * 序列/去重/历史回放属于数据源，xterm 只消费已经排好序的字节。
 *
 * `clearReplayHistory` 是唯一反向通知：数据源如果会在 surface 重挂载时回放自己
 * 保留的历史（RTT），必须在这里丢弃可回放窗口，否则"清屏"会在下一个挂载周期
 * 被回放撤销。没有独立历史的数据源（PTY/Serial）不实现即可。
 *
 * 是否接受输入不是数据源状态而是 surface prop（`inputEnabled`）：它必须随会话
 * 连接状态变化触发重新渲染，否则“断开时取消待确认粘贴”这类 effect 永远不会重跑。
 */
export interface TerminalSurfaceSource {
  input(data: string): void;
  attach(write: (data: Uint8Array | string) => void): () => void;
  /** 宿主清屏时通知数据源丢弃自己的可回放历史；没有独立历史的数据源可省略。 */
  clearReplayHistory?(): void;
}

interface TerminalSurfaceProps {
  /** 会话 ID：用于 protocol inspector 与高亮触发器事件标注，不参与底层数据路由 */
  sessionId: string;
  /** 绑定的保存会话 ID（用于持久化 Session 级高亮覆盖）；临时会话为 null */
  savedSessionId?: string | null;
  /** 当该终端处于广播组时，用于多行粘贴安全确认的目标会话名列表 */
  broadcastTargetNames?: string[];
  source: TerminalSurfaceSource;
  /** 是否启用无损高亮与观测触发器（只读回放等纯视图场景可传 false 关闭） */
  enableHighlights?: boolean;
  /**
   * 当前是否接受用户输入（断开的会话保持只读现场）。必须是响应式 prop：
   * 粘贴确认框的取消、右键菜单 Paste 的可用性都依赖它在断连时重新求值。
   */
  inputEnabled?: boolean;
  /** 终端当前是否真的显示在 Workspace 中（分屏 Pane 或当前标签） */
  isVisible?: boolean;
  /** 是否为当前活跃标签页 */
  isActive?: boolean;
  /**
   * 是否为每一行 LF 追加 CR（xterm `convertEol`）。
   *
   * 只对**不是 PTY** 的字节流开启：PTY（Local Shell / SSH）的行结束翻译由
   * 远端 termios / ConPTY 自己负责；随包的 ConPTY 引擎还会用「裸 LF + 相对光标
   * 移动」重绘行首，把 LF 改写成 CR+LF 会让那类相对移动失效、整行贴到第 0 列。
   *
   * 必填：这个选项决定字节流语义，没有任何安全默认值，必须由每个 surface 调用方
   * 按自己的流类型显式声明。
   */
  convertEol: boolean;
  /** 当前 Session 是否提供 Protocol Inspector 右侧栏 */
  allowProtocolInspect?: boolean;
  /** 提供后右键菜单出现「断开连接」 */
  onDisconnectSession?: () => void;
  /** fit 后回调真实行列数（PTY 会话用于通知远端窗口尺寸） */
  onFit?: (cols: number, rows: number) => void;
}

/** Font-box height measured exactly the way xterm measures a cell. */
function measureFontBoxHeight(fontFamily: string, fontSize: number): number {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  if (!context) return 0;
  context.font = `${fontSize}px ${fontFamily}`;
  const metrics = context.measureText("W");
  const ascent = metrics.fontBoundingBoxAscent;
  const descent = metrics.fontBoundingBoxDescent;
  if (typeof ascent === "number" && typeof descent === "number" && ascent + descent > 0) {
    return ascent + descent;
  }
  return 0;
}

/**
 * Align DOM rows to whole device pixels: xterm derives the CSS row height from
 * an integer device cell divided by the display scale, so fractional scales can
 * leave box-drawing columns on a half-pixel phase and clip them into dashes (see
 * `src/core/terminal-cell-grid.ts`). Returns true when the line height changed
 * and a refit is required.
 */
function applyCellGrid(term: XTerm): boolean {
  const fontFamily = term.options.fontFamily;
  const fontSize = term.options.fontSize;
  if (!fontFamily || !fontSize) return false;
  const fontBoxHeight = measureFontBoxHeight(fontFamily, fontSize);
  if (!(fontBoxHeight > 0)) return false;
  const plan = planIntegerCellHeight({
    lineHeight: term.options.lineHeight ?? 1,
    fontBoxHeight,
    devicePixelRatio: window.devicePixelRatio || 1,
  });
  if (!plan) return false;
  term.options.lineHeight = plan.lineHeight;
  return true;
}

/**
 * Enable the WebGL renderer only for terminals that are actually displayed.
 * xterm keeps the DOM renderer as its fallback, so an unsupported WebGL2 context
 * or a lost GPU context degrades to the DOM renderer instead of breaking. Pooled
 * hidden terminals stay on the DOM renderer, which keeps the number of live
 * WebGL contexts bounded by the visible Pane count instead of the tab count.
 *
 * Disposing on hide is deliberate, not an oversight: Chromium caps live WebGL
 * contexts per page and evicts the oldest (context loss → permanent DOM
 * fallback). Keeping every pooled terminal's context alive would trade a
 * recreate-on-switch flicker for silent downgrades once enough tabs exist.
 *
 * Returns the renderer that is now driving the surface. The downgrade is
 * reported instead of swallowed: `customGlyphs` only exists on the WebGL path,
 * so a silent fallback changes how block and box-drawing characters are drawn.
 */
function syncWebglRenderer(
  term: XTerm,
  addonRef: { current: WebglAddon | null },
  policy: TerminalRendererPolicy,
  displayed: boolean,
  onFallback: () => void,
): TerminalRendererKind {
  if (shouldUseWebglRenderer(policy, displayed)) {
    if (addonRef.current) return "webgl";
    try {
      const addon = new WebglAddon();
      addon.onContextLoss(() => {
        // Disposing the addon restores xterm's DOM renderer. A lost GPU context is
        // a downgrade too, so report it instead of leaving the state header
        // claiming a WebGL surface (see `warnRendererFallback`).
        try {
          addon.dispose();
        } catch {
          // Renderer already gone; the terminal keeps rendering through the DOM renderer.
        }
        if (addonRef.current !== addon) return;
        addonRef.current = null;
        warnRendererFallback(term, "WebGL context lost");
        onFallback();
      });
      term.loadAddon(addon);
      addonRef.current = addon;
      return "webgl";
    } catch (error) {
      addonRef.current = null;
      warnRendererFallback(term, describeRendererFailure(error));
      return DOM_TERMINAL_RENDERER;
    }
  }
  if (addonRef.current) {
    try {
      addonRef.current.dispose();
    } catch {
      // Renderer already gone; the terminal keeps rendering through the DOM renderer.
    }
    addonRef.current = null;
  }
  return DOM_TERMINAL_RENDERER;
}

/**
 * The single terminal presentation surface.
 *
 * Owns everything that makes a terminal look and behave like a TauTerm terminal —
 * xterm construction and theme, glass transparency CSS, renderer policy, cell-grid
 * alignment, search, clipboard safety, context menu and scroll-to-bottom — so a
 * second surface cannot re-derive a slightly different terminal. Data flow is the
 * caller's job via `TerminalSurfaceSource`.
 */
const TerminalSurface = ({
  sessionId,
  savedSessionId = null,
  broadcastTargetNames = [],
  source,
  enableHighlights = true,
  inputEnabled = true,
  isVisible = true,
  isActive = true,
  convertEol,
  allowProtocolInspect = false,
  onDisconnectSession,
  onFit,
}: TerminalSurfaceProps) => {
    const { t } = useTranslation();
    const { showToast } = useToast();
    const { theme, fontSize, bufferLines, terminalRenderer } = useTheme();

    const wrapperRef = useRef<HTMLDivElement>(null);
    const hostRef = useRef<HTMLDivElement>(null);
    const xtermRef = useRef<XTerm | null>(null);
    const webglAddonRef = useRef<WebglAddon | null>(null);
    const hostLifecycleRef = useRef<XtermHostLifecycle | null>(null);
    const [isAtBottom, setIsAtBottom] = useState(true);
    const [presentation, setPresentation] = useState<TerminalPresentation>(IDLE_TERMINAL_PRESENTATION);
    const [rendererKind, setRendererKind] = useState<TerminalRendererKind>(DOM_TERMINAL_RENDERER);
    const [pendingPaste, setPendingPaste] = useState<string | null>(null);
    const [contextMenu, setContextMenu] = useState<ContextMenuState>({ x: 0, y: 0, visible: false, session: null });
    const [searchOpen, setSearchOpen] = useState(false);
    const [highlightManagerOpen, setHighlightManagerOpen] = useState(false);
    /**
     * xterm 实例代次。解析管线死掉后唯一有效的恢复手段是重建实例本身：RIS/清屏
     * 只是往一个已经不再消费字节的解析器里再塞字节。
     */
    const [surfaceEpoch, setSurfaceEpoch] = useState(0);
    const [pipelineFailed, setPipelineFailed] = useState(false);
    const pipelineFailedRef = useRef(false);
    const focusAfterRebuildRef = useRef(false);

    const sourceRef = useRef(source);
    sourceRef.current = source;
    const inputEnabledRef = useRef(inputEnabled);
    inputEnabledRef.current = inputEnabled;
    const [hostMeasurable, setHostMeasurable] = useState(false);
    const hostMeasurableRef = useRef(hostMeasurable);
    hostMeasurableRef.current = hostMeasurable;
    const [searchState, setSearchState] = useState({ query: "", caseSensitive: false, isRegex: false });
    const isVisibleRef = useRef(isVisible);
    isVisibleRef.current = isVisible;
    const onFitRef = useRef(onFit);
    onFitRef.current = onFit;
    const sessionIdRef = useRef(sessionId);
    sessionIdRef.current = sessionId;
    // 实例只在挂载/重建时构造；这些 ref 让每次 open（含重建）都使用当时最新的
    // 设置，即使设置在该次构造之前刚刚变化。
    const themeRef = useRef(theme);
    themeRef.current = theme;
    const fontSizeRef = useRef(fontSize);
    fontSizeRef.current = fontSize;
    const bufferLinesRef = useRef(bufferLines);
    bufferLinesRef.current = bufferLines;
    const [surfaceTerminal, setSurfaceTerminal] = useState<XTerm | null>(null);
    const highlights = useTerminalHighlights(
      enableHighlights ? surfaceTerminal : null,
      sessionId,
      savedSessionId,
    );
    const terminalRendererRef = useRef(terminalRenderer);
    terminalRendererRef.current = terminalRenderer;
    const broadcastTargetNamesRef = useRef(broadcastTargetNames);
    broadcastTargetNamesRef.current = broadcastTargetNames;

    const restoreTerminalFocus = useCallback(() => {
      restoreFocusToTerminal(() => xtermRef.current);
    }, []);

    /** Re-read the terminal's mode mirror after a host-initiated reset. */
    const refreshPresentation = useCallback(() => {
      const term = xtermRef.current;
      if (!term) return;
      setPresentation(current => {
        const next = readTerminalPresentation(term);
        return isSameTerminalPresentation(current, next) ? current : next;
      });
    }, []);

    const commitPaste = useCallback((text: string) => {
      const term = xtermRef.current;
      if (term && text && inputEnabledRef.current) {
        if (broadcastTargetNamesRef.current.length > 1) {
          // Multi-target broadcast cannot assume every peer enabled DECSET 2004
          // bracketed paste mode; send raw text so non-bracketed targets never
          // receive stray \x1b[200~...\x1b[201~ escape sequences.
          sourceRef.current.input(text);
        } else {
          // Single terminal: xterm fires the normal input path, so pasted bytes
          // reach the host exactly like typed bytes (including bracketed-paste framing).
          term.paste(text);
        }
      }
      restoreTerminalFocus();
    }, [restoreTerminalFocus]);

    const requestPasteText = useCallback((text: string) => {
      const term = xtermRef.current;
      if (!text || !term || !inputEnabledRef.current) {
        restoreTerminalFocus();
        return;
      }
      const pasteAnalysis = analyzeTerminalPaste(text);
      const isBroadcastPaste = broadcastTargetNamesRef.current.length > 1;
      // A line break can submit input immediately when Bracketed Paste Mode (DECSET 2004)
      // is absent, or when broadcasting to multiple terminals whose bracketed-paste states
      // may differ. Very large pastes remain confirmable regardless of bracketed mode.
      const shouldWarnForLineBreak =
        pasteAnalysis.hasLineBreak && (isBroadcastPaste || !term.modes.bracketedPasteMode);
      if (shouldWarnForLineBreak || pasteAnalysis.isLargePaste) {
        setPendingPaste(text);
        return;
      }
      commitPaste(text);
    }, [commitPaste, restoreTerminalFocus]);

    const requestClipboardPaste = useCallback(async () => {
      if (!inputEnabledRef.current) {
        restoreTerminalFocus();
        return;
      }
      const clipboard = await readClipboardText();
      if (clipboard.kind === "unavailable") {
        // A denied/unavailable clipboard used to be indistinguishable from an empty
        // one, which made paste look broken. Always tell the user which happened.
        showToast("error", t("terminal.clipboardUnavailable"));
        restoreTerminalFocus();
        return;
      }
      if (clipboard.kind === "empty" || !clipboard.text) {
        restoreTerminalFocus();
        return;
      }
      requestPasteText(clipboard.text);
    }, [requestPasteText, restoreTerminalFocus, showToast, t]);

    const copySelection = useCallback(() => {
      const term = xtermRef.current;
      const selection = term?.getSelection() ?? "";
      if (!selection) {
        restoreTerminalFocus();
        return;
      }
      void copyToClipboard(selection).finally(restoreTerminalFocus);
    }, [restoreTerminalFocus]);

    const copySelectionRef = useRef(copySelection);
    copySelectionRef.current = copySelection;
    const requestClipboardPasteRef = useRef(requestClipboardPaste);
    requestClipboardPasteRef.current = requestClipboardPaste;

    /**
     * Host-side "clear screen and scrollback". The byte stream is never rewritten
     * (a remote `clear` stays VT-correct: ED2 keeps saved lines); this command is
     * the explicit user intent to drop both the viewport and the emulator history.
     * A data source that replays its own history on remount is told to drop that
     * window too, otherwise the clear would be undone by the next mount.
     */
    const clearSurface = useCallback(() => {
      const term = xtermRef.current;
      if (!term) return;
      clearTerminalSurface(term);
      sourceRef.current.clearReplayHistory?.();
    }, []);

    /** Full terminal reset (RIS); also refreshes the read-only presentation mirror. */
    const resetSurface = useCallback(() => {
      const term = xtermRef.current;
      if (!term) return;
      resetTerminalSurface(term);
      refreshPresentation();
    }, [refreshPresentation]);

    /**
     * 重建终端实例——唯一能把死掉的解析管线救回来的操作。
     *
     * 清屏/重置（RIS）都只是继续向一个不再消费字节的解析器投喂数据；只有销毁并
     * 重新构造 xterm 才能恢复。重建同样丢弃可回放历史，这样"重建后画面为空"
     * 对所有数据源都成立（RTT 否则会在 attach 时把旧屏幕整段回放回来）。
     */
    const rebuildSurface = useCallback(() => {
      pipelineFailedRef.current = false;
      setPipelineFailed(false);
      focusAfterRebuildRef.current = true;
      sourceRef.current.clearReplayHistory?.();
      setSurfaceEpoch(epoch => epoch + 1);
    }, []);

    /**
     * The single target object for the globally registered terminal actions.
     * It delegates to refs so shortcuts always act on the live surface even when
     * the surrounding React tree re-renders without touching this instance.
     *
     * Clear/reset restore focus here, inside the shared implementation: every entry
     * point (context menu, shortcut, command palette) must behave identically, and
     * a palette invocation otherwise leaves focus on the closing overlay.
     */
    const commandTarget = useMemo<TerminalCommandTarget>(() => ({
      copySelection: () => copySelectionRef.current(),
      requestPaste: () => { void requestClipboardPasteRef.current(); },
      selectAll: () => xtermRef.current?.selectAll(),
      toggleSearch: () => setSearchOpen(open => !open),
      clear: () => {
        clearSurface();
        restoreTerminalFocus();
      },
      reset: () => {
        resetSurface();
        restoreTerminalFocus();
      },
    }), [clearSurface, resetSurface, restoreTerminalFocus]);

    const scheduleFit = useCallback(() => {
      hostLifecycleRef.current?.scheduleFit();
    }, []);

    // 共享 xterm host lifecycle 统一负责可测量后 open、RAF fit 合并与 dispose 顺序。
    useEffect(() => {
      const host = hostRef.current;
      if (!host || hostLifecycleRef.current) return;

      let inputDisposable: { dispose(): void } | null = null;
      let scrollDisposable: { dispose(): void } | null = null;
      let presentationDisposable: { dispose(): void } | null = null;
      let detachSource: (() => void) | null = null;

      // 写管线健康状态：只属于当前 xterm 实例，重建后从零开始。
      // `oldestQueuedAt` 是当前积压开始交付的时刻，只用于失败说明；停摆判定使用
      // `stallWatch`：宽限在积压开始或最近一次解析推进时固定，之后的到达量不会
      // 无限延长已经死掉的解析器的截止时间。
      let queuedChunks = 0;
      // Bytes handed to xterm but not yet parsed. The stall allowance scales with this: a
      // large backlog (e.g. flushed after the window was hidden) legitimately takes longer
      // than a fixed five-second window, and treating "slow" as "dead" permanently stopped
      // reading output.
      let queuedBytes = 0;
      let oldestQueuedAt = 0;
      let stallWatch = beginStallWatch(performance.now());
      let stallTimer: number | null = null;

      const clearStallTimer = () => {
        if (stallTimer !== null) {
          window.clearTimeout(stallTimer);
          stallTimer = null;
        }
      };

      /**
       * 判定"字节已交付、但解析不再推进"。
       *
       * 这是 xterm 写管线停摆的唯一外部可观测证据：WriteBuffer 只有一个消费者，
       * 解析异常逸出后不会重排，屏幕定格而 PTY 继续运行。失败后停止继续投喂
       * （否则只会堆到 xterm 的丢弃阈值后抛错），把恢复交给用户可见的重建入口。
       */
      const failPipeline = (reason: string) => {
        clearStallTimer();
        pipelineFailedRef.current = true;
        setPipelineFailed(true);
        reportFrontendError("terminal.pipeline", new Error(reason), sessionIdRef.current);
      };

      const checkStall = () => {
        stallTimer = null;
        if (pipelineFailedRef.current || queuedChunks === 0) return;
        const now = performance.now();
        if (stallExpired(stallWatch, now)) {
          failPipeline(
            `terminal output pipeline made no progress for ${Math.round(now - stallWatch.lastProgressAt)}ms (budget ${Math.round(stallWatch.budgetMs)}ms) with ${queuedChunks} chunk(s), ${queuedBytes} byte(s) queued`,
          );
          return;
        }
        stallTimer = window.setTimeout(checkStall, PIPELINE_STALL_CHECK_MS);
      };

      /** 只在有未解析字节时安排判定；空闲终端不产生轮询。 */
      const armStallCheck = () => {
        if (stallTimer !== null || pipelineFailedRef.current) return;
        stallTimer = window.setTimeout(checkStall, PIPELINE_STALL_CHECK_MS);
      };

      const lifecycle = mountXtermHost(host, {
        create: () => {
          const terminal = new XTerm(createTerminalOptions({
            theme: themeRef.current,
            convertEol,
            fontSize: fontSizeRef.current,
            scrollback: bufferLinesRef.current,
          }));
          const fitAddon = new FitAddon();
          terminal.loadAddon(fitAddon);
          terminal.loadAddon(new WebLinksAddon());

          terminal.attachCustomKeyEventHandler((e) => {
            // Terminal compatibility aliases remain explicit at the xterm boundary:
            // Ctrl+Insert = copy, Shift+Insert = paste, Meta+C = copy, Meta+V = paste.
            // Ctrl+C / Ctrl+V keep their PTY meanings and are never remapped here.
            const isKeyDown = e.type === "keydown";
            const lowerKey = e.key.toLowerCase();
            const compatibilityCopy = e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.key === "Insert";
            const compatibilityPaste = e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.key === "Insert";
            const macCopy = e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && lowerKey === "c";
            const macPaste = e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && lowerKey === "v";

            if (compatibilityCopy || macCopy) {
              e.preventDefault();
              e.stopPropagation();
              if (isKeyDown) copySelectionRef.current();
              return false;
            }
            if (compatibilityPaste || macPaste) {
              e.preventDefault();
              e.stopPropagation();
              if (isKeyDown) void requestClipboardPasteRef.current();
              return false;
            }

            const matched = shortcutRegistry.match(e);
            if (matched) return false;
            return true;
          });

          return {
            terminal,
            fitAddon,
            onOpened: () => {
              xtermRef.current = terminal;
              setSurfaceTerminal(terminal);

              // 新实例从健康状态开始：失败态不跨重建保留。
              pipelineFailedRef.current = false;
              setPipelineFailed(false);
              queuedChunks = 0;
              queuedBytes = 0;
              oldestQueuedAt = 0;
              stallWatch = beginStallWatch(performance.now());
              if (focusAfterRebuildRef.current) {
                focusAfterRebuildRef.current = false;
                focusTerminalOnActivation(() => xtermRef.current);
              }

              // Prefer the WebGL renderer for displayed terminals: it draws
              // block/box glyphs as exact quads (see `customGlyphs`), which keeps
              // pixel-art logos, TUI frames and character scrollbars free of DOM
              // cell seams. Hidden pooled terminals stay on the DOM renderer.
              setRendererKind(syncWebglRenderer(
                terminal,
                webglAddonRef,
                terminalRendererRef.current,
                isVisibleRef.current && hostMeasurableRef.current,
                () => { setRendererKind(DOM_TERMINAL_RENDERER); },
              ));

              // Align rows to whole device pixels after the font is actually loaded;
              // a refit is required because a taller cell changes the row count.
              const alignCellGrid = () => {
                if (xtermRef.current !== terminal) return;
                if (applyCellGrid(terminal)) scheduleFit();
              };
              const fontsReady = document.fonts?.ready;
              if (fontsReady) {
                void fontsReady
                  .then(() => requestAnimationFrame(alignCellGrid))
                  .catch(() => requestAnimationFrame(alignCellGrid));
              } else {
                requestAnimationFrame(alignCellGrid);
              }

              // Input must be subscribed before the host replays its buffered output:
              // shells may answer DSR cursor-position queries while that replay is being
              // parsed, and a missing subscriber blocks them.
              inputDisposable = terminal.onData((data) => {
                if (!inputEnabledRef.current) return;
                sourceRef.current.input(data);
              });
              scrollDisposable = terminal.onScroll((viewportY: number) => {
                const buffer = terminal.buffer.active;
                const viewportBottom = viewportY + terminal.rows;
                setIsAtBottom(viewportBottom >= buffer.baseY - SCROLL_BOTTOM_TOLERANCE);
              });
              setPresentation(readTerminalPresentation(terminal));
              presentationDisposable = terminal.onWriteParsed(() => {
                setPresentation(current => {
                  const next = readTerminalPresentation(terminal);
                  return isSameTerminalPresentation(current, next) ? current : next;
                });
              });

              // 每个交付给 xterm 的 chunk 都在解析完成回调里销账：销账不再发生，
              // 就是"管线已死"的证据（WriteBuffer 不会自愈，也不会重新调度）。
              detachSource = sourceRef.current.attach((data) => {
                if (xtermRef.current !== terminal) return;
                if (pipelineFailedRef.current) return;
                if (queuedChunks === 0) {
                  oldestQueuedAt = performance.now();
                  stallWatch = beginStallWatch(oldestQueuedAt);
                }
                queuedChunks += 1;
                const chunkBytes = typeof data === "string" ? utf8ByteLength(data) : data.byteLength;
                queuedBytes += chunkBytes;
                armStallCheck();
                try {
                  terminal.write(data, () => {
                    if (queuedChunks > 0) queuedChunks -= 1;
                    queuedBytes = Math.max(0, queuedBytes - chunkBytes);
                    stallWatch = noteStallProgress(performance.now(), queuedBytes);
                  });
                } catch (error) {
                  queuedChunks = 0;
                  queuedBytes = 0;
                  // Diagnostic reason only (reportFrontendError); the user sees i18n copy.
                  failPipeline(`terminal.write threw: ${appErrorDetail(error) ?? "unknown"}`);
                }
              });
            },
            onDispose: () => {
              clearStallTimer();
              detachSource?.();
              detachSource = null;
              inputDisposable?.dispose();
              scrollDisposable?.dispose();
              presentationDisposable?.dispose();
              inputDisposable = null;
              scrollDisposable = null;
              presentationDisposable = null;
              webglAddonRef.current = null;
              setPresentation(IDLE_TERMINAL_PRESENTATION);
              setRendererKind(DOM_TERMINAL_RENDERER);
              if (xtermRef.current === terminal) xtermRef.current = null;
              setSurfaceTerminal(current => (current === terminal ? null : current));
            },
          };
        },
        onFit: (terminal) => onFitRef.current?.(terminal.cols, terminal.rows),
        onMeasurable: (measurable) => setHostMeasurable(measurable),
      });
      hostLifecycleRef.current = lifecycle;

      return () => {
        if (hostLifecycleRef.current === lifecycle) {
          hostLifecycleRef.current = null;
        }
        lifecycle.dispose();
      };
      // xterm 实例只在挂载与用户显式重建时构造（`surfaceEpoch`）：主题/字号/可见性
      // 由下方 effect 热更新，`convertEol` 是每个插件的常量。
    }, [surfaceEpoch]);

    // 主题变化时动态更新终端配色，无需销毁重建
    useEffect(() => {
      const term = xtermRef.current;
      if (!term) return;
      term.options.theme = createTerminalTheme(theme);
    }, [theme]);

    // 字体大小 / 行缓冲实时更新：通过 context 驱动，设置页滑块拖动时即时生效
    useEffect(() => {
      const term = xtermRef.current;
      if (!term) return;
      term.options.fontSize = fontSize;
      applyCellGrid(term);
      term.options.scrollback = bufferLines;
      scheduleFit();
    }, [fontSize, bufferLines, scheduleFit]);

    // 当标签页变为活跃时重新调整终端尺寸。
    // 外层 rAF 等待 Pane 布局提交，scheduleFit 再合并到统一的下一帧 fit。

    // Display scale and resume recovery.
    //
    // Moving the window to a monitor with a different scale factor (or waking from sleep)
    // changes how many device pixels one CSS pixel is. xterm re-measures its own cells, but the
    // host's integer-row plan (`applyCellGrid`) was computed from the old DPR and only used to
    // be recomputed on tab activation — so rows landed on half pixels and the host's
    // `overflow: clip` cut TUI borders and the last row until the user switched tabs.
    //
    // `matchMedia('(resolution: Xdppx)')` fires when the effective DPR changes; it is re-armed
    // for the new value each time. Visibility/focus are treated as a resume signal: both a
    // wake from sleep and a return from a hidden window need the same re-measure + fit.
    useEffect(() => {
      let disposeMedia: (() => void) | null = null;
      let pending = 0;

      const refresh = () => {
        if (pending) return;
        pending = requestAnimationFrame(() => {
          pending = 0;
          const term = xtermRef.current;
          if (!term) return;
          applyCellGrid(term);
          scheduleFit();
        });
      };

      const subscribeDpr = () => {
        disposeMedia?.();
        const query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
        const onChange = () => {
          subscribeDpr();
          refresh();
        };
        query.addEventListener("change", onChange, { once: true });
        disposeMedia = () => query.removeEventListener("change", onChange);
      };

      const onVisibility = () => {
        if (!document.hidden) refresh();
      };

      subscribeDpr();
      document.addEventListener("visibilitychange", onVisibility);
      window.addEventListener("focus", refresh);
      return () => {
        disposeMedia?.();
        document.removeEventListener("visibilitychange", onVisibility);
        window.removeEventListener("focus", refresh);
        if (pending) cancelAnimationFrame(pending);
      };
    }, [scheduleFit]);

    useEffect(() => {
      if (!isActive) return;
      const raf = requestAnimationFrame(() => {
        const term = xtermRef.current;
        if (term) applyCellGrid(term);
        scheduleFit();
      });
      return () => cancelAnimationFrame(raf);
    }, [isActive, scheduleFit]);

    // 焦点所有权：连接完成、切换标签、切换分屏之后终端必须自己拿到键盘焦点，
    // 否则按键会落到宿主按钮上——用户看到的是"输出在动但终端没反应"。
    // 具体是否允许聚焦（弹窗打开/真实输入框有焦点时不许抢）由 terminalFocus 决定。
    //
    // 同一次激活也把本 surface 登记为终端命令目标：清屏/重置/复制/粘贴等全局
    // action 只注册一次，必须作用于"用户当前真正面对的那个终端"，而不是某个视图
    // 私有的终端池。隐藏 Pane、后台标签和不可测量的 RTT 视图都不会成为目标。
    useEffect(() => {
      if (!isActive || !isVisible || !hostMeasurable) return;
      setActiveTerminalCommandTarget(commandTarget);
      focusTerminalOnActivation(() => xtermRef.current);
      return () => releaseActiveTerminalCommandTarget(commandTarget);
    }, [commandTarget, isActive, isVisible, hostMeasurable]);

    // Renderer follows display state: GPU rendering only while the terminal is
    // actually shown, DOM renderer while pooled/hidden.
    useEffect(() => {
      const term = xtermRef.current;
      if (!term) return;
      setRendererKind(syncWebglRenderer(
        term,
        webglAddonRef,
        terminalRenderer,
        isVisible && hostMeasurable,
        () => { setRendererKind(DOM_TERMINAL_RENDERER); },
      ));
    }, [hostMeasurable, isVisible, terminalRenderer]);

    // 接管系统 paste 事件的 capture 阶段，确保不会先被 xterm 默认处理后再重复发送。
    // 所有入口（系统 paste / 快捷键 / 右键菜单）最终统一进入 requestPasteText → term.paste。
    const handlePasteCapture = useCallback((e: React.ClipboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const text = e.clipboardData.getData("text");
      if (text) requestPasteText(text);
    }, [requestPasteText]);

    // 右键上下文菜单：始终显示自定义菜单，避免浏览器默认菜单弹出
    const handleContextMenu = useCallback((e: React.MouseEvent) => {
      e.preventDefault();
      const { clientX, clientY } = e;
      // 只打开菜单，不预读系统剪贴板。剪贴板访问必须由明确的 Paste 动作触发。
      setContextMenu({ x: clientX, y: clientY, visible: true, session: null });
    }, []);

    const closeContextMenu = useCallback(() => {
      setContextMenu(prev => ({ ...prev, visible: false }));
    }, []);

    const contextMenuItems = useMemo((): ContextMenuItem[] => {
      const term = xtermRef.current;
      const hasSel = term ? term.hasSelection() : false;

      const items: ContextMenuItem[] = [
        { id: "copy", label: t("terminal.copy", "Copy"), icon: "clipboard", disabled: !hasSel },
        ...(allowProtocolInspect
          ? [{
              id: "inspectProtocol",
              label: t("terminal.inspectProtocol", "Inspect selection"),
              icon: "search" as const,
              disabled: !hasSel,
            }]
          : []),
        { id: "paste", label: t("terminal.paste", "Paste"), icon: "paste", disabled: !inputEnabled },
        { id: "sep1", label: "", type: "separator" },
        { id: "selectAll", label: t("terminal.selectAll", "Select All"), icon: "edit" },
        { id: "sep2", label: "", type: "separator" },
        { id: "search", label: t("terminal.search", "Search..."), icon: "search" },
        ...(enableHighlights
          ? [{ id: "highlights", label: t("highlights.title"), icon: "appearance" as const }]
          : []),
        { id: "clear", label: t("terminal.clear", "Clear"), icon: "trash" },
        { id: "resetTerminal", label: t("terminal.reset", "Reset Terminal"), icon: "refresh" },
      ];

      // 仅连接中显示「断开连接」（破坏性操作，danger 样式，放在末尾）
      if (onDisconnectSession) {
        items.push({ id: "sep3", label: "", type: "separator" });
        items.push({
          id: "disconnect",
          label: t("contextMenu.disconnect", "Disconnect"),
          icon: "stop",
          danger: true,
        });
      }
      return items;
    }, [allowProtocolInspect, enableHighlights, t, onDisconnectSession, inputEnabled, contextMenu]);

    const handleContextMenuSelect = useCallback((itemId: string) => {
      const term = xtermRef.current;
      if (!term) return;
      switch (itemId) {
        case "copy":
          copySelectionRef.current();
          break;
        case "inspectProtocol": {
          const selection = term.getSelection();
          if (selection) {
            window.dispatchEvent(
              new CustomEvent("tauterm:protocol-inspect", {
                detail: { sessionId: sessionIdRef.current, input: selection },
              }),
            );
          }
          restoreTerminalFocus();
          break;
        }
        case "paste":
          void requestClipboardPasteRef.current();
          break;
        case "selectAll":
          term.selectAll();
          restoreTerminalFocus();
          break;
        case "search":
          setSearchOpen(true);
          break;
        case "highlights":
          setHighlightManagerOpen(true);
          break;
        case "clear":
          commandTarget.clear();
          break;
        case "resetTerminal":
          commandTarget.reset();
          break;
        case "disconnect":
          onDisconnectSession?.();
          break;
      }
    }, [commandTarget, onDisconnectSession, restoreTerminalFocus]);

    // Read-only mode summary for the context-menu header. It explains why a
    // full-screen app may behave differently (and why Shift is needed to select)
    // without overlaying the terminal content with a permanent badge.
    const modeHeader = useMemo(() => {
      const parts: string[] = [];
      if (presentation.alternateScreen) {
        parts.push(t("terminal.fullscreenApp", "Full-screen app"));
      }
      if (presentation.alternateScreen || presentation.mouseTrackingMode !== "none") {
        parts.push(t("terminal.mouseReporting", "Mouse reporting: {{mode}}", {
          mode: presentation.mouseTrackingMode,
        }));
      }
      // Only the degraded case is worth surfacing: a WebGL surface draws block and
      // box-drawing glyphs as exact quads, the DOM fallback uses the font and can
      // fragment pixel-art logos (the app must never hide that difference again).
      if (rendererKind === DOM_TERMINAL_RENDERER) {
        parts.push(terminalRenderer === "cpu"
          ? t("terminal.rendererCpu", "Renderer: CPU (WebGL disabled)")
          : t("terminal.rendererFallback", "Renderer: DOM fallback (no WebGL)"));
      }
      return parts.length > 0 ? parts.join(" · ") : null;
    }, [presentation, rendererKind, terminalRenderer, t]);

    useEffect(() => {
      // A pending confirmation belongs to exactly one active terminal. If the
      // session disconnects or the user switches Pane/Session, cancel it instead
      // of allowing a later confirmation to target a hidden/inactive terminal.
      if ((!inputEnabled || !isActive) && pendingPaste !== null) {
        setPendingPaste(null);
      }
    }, [inputEnabled, isActive, pendingPaste]);

    useEffect(() => {
      // The search overlay is positioned from this surface's box, so it must not stay
      // open once the Pane/session is hidden behind another one. Non-terminal Session
      // views are kept mounted and hidden with `display: none`, which only the host's
      // measurable size can observe.
      if (!isActive || !isVisible || !hostMeasurable) setSearchOpen(false);
    }, [hostMeasurable, isActive, isVisible]);

    const handlePasteConfirm = useCallback(() => {
      const text = pendingPaste;
      setPendingPaste(null);
      if (text) commitPaste(text);
    }, [commitPaste, pendingPaste]);

    const handlePasteCancel = useCallback(() => {
      setPendingPaste(null);
      restoreTerminalFocus();
    }, [restoreTerminalFocus]);

    const closeSearch = useCallback(() => {
      setSearchOpen(false);
      restoreTerminalFocus();
    }, [restoreTerminalFocus]);

    return (
      <div className={styles.wrapper} ref={wrapperRef}>
        {/* 失活的解析管线是一条"假终端"：必须明确告知并给出唯一可行的恢复动作。
            提示条在终端上方占一行，不覆盖仍然可读的故障画面。 */}
        {pipelineFailed && (
          <div className={`liquid-glass ${styles.pipelineFailure}`} role="alert">
            <div className={styles.pipelineFailureText}>
              <span className={styles.pipelineFailureTitle}>
                {t("terminal.pipelineFailedTitle")}
              </span>
              <span className={styles.pipelineFailureDetail}>
                {t("terminal.pipelineFailedDetail")}
              </span>
            </div>
            <GlassButton variant="secondary" size="sm" onClick={rebuildSurface}>
              {t("terminal.pipelineRebuild")}
            </GlassButton>
          </div>
        )}
        <div
          key={surfaceEpoch}
          ref={hostRef}
          className={styles.host}
          onPasteCapture={handlePasteCapture}
          onContextMenu={handleContextMenu}
        />
        <ScrollToBottomButton
          visible={!isAtBottom}
          onClick={() => {
            xtermRef.current?.scrollToBottom();
            setIsAtBottom(true);
          }}
        />
        <SearchBar
          isOpen={searchOpen}
          onClose={closeSearch}
          terminal={surfaceTerminal}
          savedQuery={searchState.query}
          savedCaseSensitive={searchState.caseSensitive}
          savedIsRegex={searchState.isRegex}
          onSaveState={(query, caseSensitive, isRegex) => setSearchState({ query, caseSensitive, isRegex })}
          onOpenHighlights={enableHighlights ? () => setHighlightManagerOpen(true) : undefined}
          activeHighlightCount={enableHighlights ? highlights.activeRuleCount : 0}
          viewportRef={wrapperRef}
        />
        {enableHighlights && (
          <HighlightManagerDialog
            open={highlightManagerOpen}
            onClose={() => {
              setHighlightManagerOpen(false);
              restoreTerminalFocus();
            }}
            personalProfiles={highlights.personalProfiles}
            sessionOverride={highlights.sessionOverride}
            matchCounts={highlights.matchCounts}
            isSavedSession={Boolean(savedSessionId)}
            onSavePersonalProfiles={highlights.savePersonalProfiles}
            onChangeSessionOverride={highlights.setSessionOverride}
            onResetCounts={highlights.resetCounts}
          />
        )}
        <ContextMenu
          state={contextMenu}
          items={contextMenuItems}
          header={modeHeader ? { label: modeHeader } : null}
          onSelect={handleContextMenuSelect}
          onClose={closeContextMenu}
        />
        <PasteSafetyDialog
          text={pendingPaste}
          broadcastTargetNames={broadcastTargetNames}
          onConfirm={handlePasteConfirm}
          onCancel={handlePasteCancel}
        />
      </div>
    );
};

export default TerminalSurface;

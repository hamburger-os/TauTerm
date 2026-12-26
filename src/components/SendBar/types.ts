/** 发送栏模式 */
export type SendBarMode = "basic" | "command" | "auto-reply" | "script";

/** 基础发送模式中的换行符类型 */
export type NewlineMode = "crlf" | "lf" | "cr" | "none";

/** 基础发送模式中的发送模式 */
export type SendMode = "text" | "hex";

/** 基础发送历史条目（全局持久化于 Rust ConfigStore，保留最近 50 条） */
export interface BasicSendHistoryEntry {
  text: string;
  sendMode: SendMode;
  newlineMode: NewlineMode;
  updatedAt: number;
}

/** 指令面板中的单条命令 */
export interface CommandItem {
  id: string;
  command: string;
  format: SendMode;
  newline: NewlineMode;
  note: string;
  delay: number; // ms
}

/** 指令面板的命令配置 */
export interface CommandConfig {
  id: string;
  version: 2;
  name: string;
  defaultDelay: number;
  commands: CommandItem[];
}

// ── 自动应答模式 ──────────────────────────────────────

/** 匹配模式 */
export type MatchMode =
  | "contains"
  | "equals"
  | "starts_with"
  | "regex"
  | "lua_pattern";

/** 匹配策略 */
export type MatchStrategy = "first" | "all";

/** 匹配表达式格式 */
export type MatchFormat = "text" | "hex";

/** 触发类型：数据驱动 | 定时器 */
export type TriggerType = "data" | "timer";

/** 条件间组合逻辑 */
export type ConditionLogic = "and" | "or";

/** 单个匹配条件（用于多条件组合逻辑） */
export interface MatchCondition {
  /** 匹配模式字符串 */
  pattern: string;
  /** 匹配方式 */
  mode: MatchMode;
  /** 是否区分大小写 */
  caseSensitive: boolean;
  /** 取反：true 表示"不匹配时才触发" */
  negate: boolean;
  /** 匹配格式（默认 text） */
  matchFormat?: MatchFormat;
}

/** 序列回复中的单个动作。 */
export interface ReplyAction {
  /** 本步延时 (ms) */
  delayMs: number;
  /** 回复数据，支持 {{MACRO}} 模板 */
  data: string;
  /** 回复格式 */
  format: "text" | "hex";
}

/** 单条自动应答规则
 *
 * 统一模型：匹配条件一律以 conditions 数组表示（data 规则至少 1 条），
 * timer 规则 conditions 为空。 */
export interface AutoReplyRule {
  id: string;
  /** 可选标签，用于标识规则用途 */
  label?: string;

  // ── 触发方式 ──
  /** 触发类型 */
  triggerType: TriggerType;
  /** 定时器间隔 (ms)（triggerType = "timer" 时使用） */
  timerIntervalMs: number;

  // ── 匹配条件（data 规则）──
  /** 匹配条件列表（data 规则至少 1 条） */
  conditions: MatchCondition[];
  /** 条件间逻辑 */
  conditionLogic: ConditionLogic;

  // ── 回复动作 ──
  /** 动作列表，支持拖拽排序 */
  actions: ReplyAction[];

  // ── 执行控制 ──
  /** 是否启用此规则 */
  enabled: boolean;
  /** 冷却时间 (ms)，0 = 无冷却 */
  cooldownMs: number;
}

/** 自动应答规则集配置 */
export type ReplyFraming = "line" | "chunk";

export interface AutoReplyConfig {
  id: string;
  framing: ReplyFraming;
  name: string;
  /** 匹配策略：first = 首条命中即停 | all = 全部执行 */
  matchStrategy: MatchStrategy;
  rules: AutoReplyRule[];
}

// ── 脚本模式 ──────────────────────────────────────────

/** 可复用脚本工程资产；持久化权威源为 Rust ConfigStore。 */
export interface ScriptRecord {
  id: string;
  name: string;
  code: string;
  createdAt: number;
  updatedAt: number;
}

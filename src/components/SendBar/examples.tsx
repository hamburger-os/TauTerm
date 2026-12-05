import { Children, useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { AutoReplyConfig, AutoReplyRule, CommandConfig, ScriptRecord } from "./types";
import echo from "./examples/echo.lua?raw";
import collect from "./examples/collect.lua?raw";
import modbus from "./examples/modbus-read.lua?raw";
import timer from "./examples/timer.lua?raw";
import nmea from "./examples/nmea.lua?raw";
import handshake from "./examples/handshake.lua?raw";
import linuxClock from "./examples/linux-clock.lua?raw";

interface Example<T> {
  id: string;
  title: string;
  create: (name: string) => T;
}

function commandExample(id: string, commands: string[], newline: "lf" | "crlf"): Example<CommandConfig> {
  return {
    id, title: "automationExamples." + id,
    create: name => ({
      id, name, version: 2, defaultDelay: 300,
      commands: commands.map((command, index) => ({
        id: id + "-" + index, command, format: "text", newline, note: "", delay: 300,
      })),
    }),
  };
}

const atReplies = [
  { id: "attention", command: "AT", response: "OK\r\n" },
  { id: "mode", command: "AT+CWMODE?", response: "+CWMODE:1\r\nOK\r\n" },
  { id: "version", command: "AT+GMR", response: "TauTerm test fixture\r\nOK\r\n" },
];

const scpiReplies = [
  { id: "identify", command: "*IDN?", response: "TauTerm,SCPI fixture,0,1.0\n" },
  { id: "complete", command: "*OPC?", response: "1\n" },
];

export const COMMAND_EXAMPLES = [
  commandExample("linux", ["uname -a", "date -u", "uptime", "df -h", "cat /etc/os-release"], "lf"),
  commandExample("busybox", ["uname -a", "date -u", "uptime", "df -h", "cat /proc/meminfo"], "lf"),
  commandExample("atSend", atReplies.map(item => item.command), "crlf"),
  commandExample("scpiSend", scpiReplies.map(item => item.command), "lf"),
  commandExample("pingSend", ["PING", "INFO?"], "crlf"),
  commandExample("linuxNetwork", ["ip addr show", "ip route show", "cat /proc/net/dev"], "lf"),
];

function rule(id: string, pattern: string, response: string): AutoReplyRule {
  return {
    id, triggerType: "data", timerIntervalMs: 1000,
    conditions: [{ pattern, mode: "equals", caseSensitive: true, negate: false }],
    conditionLogic: "and", enabled: true, cooldownMs: 0,
    actions: [{ format: "text", data: response, delayMs: 0 }],
  };
}

function replyExample(id: string, rules: AutoReplyRule[]): Example<AutoReplyConfig> {
  return {
    id, title: "automationExamples." + id,
    create: name => ({ id, name, framing: "line", matchStrategy: "first", rules }),
  };
}

export const REPLY_EXAMPLES = [
  replyExample("atReply", atReplies.map(item => rule(item.id, item.command, item.response))),
  replyExample("scpiReply", scpiReplies.map(item => rule(item.id, item.command, item.response))),
  replyExample("ping", [
    rule("ping", "PING", "PONG\r\n"),
    rule("info", "INFO?", "DEVICE=TauTerm fixture\r\n"),
  ]),
  replyExample("telemetry", [{
    ...rule("sample", "", "T={{RANDOM(18,28)}},SEQ={{COUNTER}}\r\n"),
    triggerType: "timer", timerIntervalMs: 1000, conditions: [],
  }]),
  replyExample("capture", [{
    ...rule("capture", "", "SEQ={{CAPTURE(1)}}\r\n"),
    conditions: [{ pattern: "^GET ([0-9]+)$", mode: "regex", caseSensitive: true, negate: false }],
  }]),
];

function scriptExample(id: string, code: string): Example<ScriptRecord> {
  return {
    id, title: "automationExamples." + id,
    create: name => ({ id, name, code, createdAt: Date.now(), updatedAt: Date.now() }),
  };
}

export const SCRIPT_EXAMPLES = [
  scriptExample("echo", echo),
  scriptExample("collect", collect),
  scriptExample("timer", timer),
  scriptExample("modbus", modbus),
  scriptExample("nmea", nmea),
  scriptExample("handshake", handshake),
  scriptExample("linuxClock", linuxClock),
];

const exampleId = (example: { id: string }) => "builtin:" + example.id;

export function hasBuiltinExample<T>(examples: readonly Example<T>[], id: string) {
  return examples.some(example => exampleId(example) === id);
}

/** Built-ins are derived from the catalog and never inserted into the user's asset store. */
export function useBuiltinExample<T>(
  examples: readonly Example<T>[],
  selectedId: string | null,
  hasPersonalAssets: boolean,
) {
  const { t } = useTranslation();
  const selected = examples.find(example => exampleId(example) === selectedId)
    ?? (hasPersonalAssets ? undefined : examples[0]);
  return useMemo(() => selected && ({
    ...selected.create(t(selected.title)),
    id: exampleId(selected),
  }), [selected, t]);
}

export function AssetOptions<T>({ examples, children }: {
  examples: readonly Example<T>[];
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  return <>
    {Children.toArray(children).length > 0 && <optgroup label={t("sendBar.personalAssets")}>{children}</optgroup>}
    <optgroup label={t("sendBar.builtinExamples")}>
      {examples.map(example => (
        <option key={example.id} value={exampleId(example)}>{t(example.title)}</option>
      ))}
    </optgroup>
  </>;
}

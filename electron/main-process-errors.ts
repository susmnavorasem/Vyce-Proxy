// electron/main-process-errors.ts — monitor-only diagnostics for Electron main-process faults.

import fs from "node:fs";

export type MainProcessErrorEventKind = "uncaughtExceptionMonitor";

export interface MainProcessErrorRecordInput {
  timestamp: string;
  eventKind: MainProcessErrorEventKind;
  pid: number;
  appVersion: string;
  reason: unknown;
}

interface ProcessEventSource {
  readonly pid: number;
  on(
    event: "uncaughtExceptionMonitor",
    listener: (error: Error, origin: NodeJS.UncaughtExceptionOrigin) => void,
  ): unknown;
}

export interface MainProcessErrorDiagnosticOptions {
  processRef?: ProcessEventSource;
  getLogPath: () => string;
  getAppVersion: () => string;
  appendRecord?: (logPath: string, record: string) => void;
}

const RECORD_DELIMITER = "-".repeat(72);
const UNAVAILABLE = "[unavailable]";
const STACK_FRAMES_UNAVAILABLE = "[stack frames unavailable]";
const MAX_STACK_FRAMES = 8;
const MAX_STACK_LINES = 32;
const MAX_STACK_LINE_LENGTH = 4_096;

const SAFE_ERROR_NAMES = new Set([
  "Error",
  "AggregateError",
  "EvalError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "TypeError",
  "URIError",
  "AbortError",
  "AssertionError",
]);
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const SAFE_APP_VERSION = /^v?\d{1,5}(?:\.\d{1,5}){0,3}$/;
const STACK_POSITION = /:(\d{1,7}):(\d{1,7})$/;
const NODE_LOCATION = /^node:(?:internal\/)?[A-Za-z0-9_./-]+$/;
const WINDOWS_PATH = /^[A-Za-z]:[\\/](?:[^\\/?#\r\n]+[\\/])*[^\\/?#\r\n]+$/;
const POSIX_PATH = /^\/(?:[^/?#\r\n]+\/)*[^/?#\r\n]+$/;
const FILE_URL_PATH = /^file:\/\/(?:\/[A-Za-z]:[\\/]|\/)(?:[^/?#\r\n]+[\\/])*[^/?#\r\n]+$/;

function safelyRead(value: () => unknown): unknown {
  try {
    return value();
  } catch {
    return undefined;
  }
}

function safeTimestamp(value: unknown): string {
  return typeof value === "string" && ISO_TIMESTAMP.test(value) ? value : UNAVAILABLE;
}

function safeEventKind(value: unknown): string {
  return value === "uncaughtExceptionMonitor" ? value : UNAVAILABLE;
}

function safePid(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : UNAVAILABLE;
}

function safeAppVersion(value: unknown): string {
  return typeof value === "string" && SAFE_APP_VERSION.test(value) ? value : UNAVAILABLE;
}

function safeErrorName(value: unknown): string {
  return typeof value === "string" && SAFE_ERROR_NAMES.has(value) ? value : UNAVAILABLE;
}

function classifyStackLocation(location: string): "application" | "node" | null {
  const position = STACK_POSITION.exec(location);
  if (!position) return null;

  const pathWithoutPosition = location.slice(0, position.index);
  const pathWithoutQueryOrFragment = pathWithoutPosition.replace(/[?#].*$/, "");
  if (pathWithoutQueryOrFragment.length === 0) return null;

  if (NODE_LOCATION.test(pathWithoutQueryOrFragment)) return "node";
  if (
    WINDOWS_PATH.test(pathWithoutQueryOrFragment)
    || POSIX_PATH.test(pathWithoutQueryOrFragment)
    || FILE_URL_PATH.test(pathWithoutQueryOrFragment)
  ) {
    return "application";
  }
  return null;
}

function formatStackFrame(line: string): string | null {
  if (line.length > MAX_STACK_LINE_LENGTH) return null;

  const frame = /^\s*at\s+(?:async\s+)?(?:(?:[^()\r\n]+?)\s+\()?([^()\r\n]+)\)?\s*$/.exec(line);
  if (!frame) return null;

  const location = frame[1];
  const position = STACK_POSITION.exec(location);
  if (!position) return null;

  const source = classifyStackLocation(location);
  if (!source) return null;

  const lineNumber = Number(position[1]);
  const columnNumber = Number(position[2]);
  if (!Number.isSafeInteger(lineNumber) || !Number.isSafeInteger(columnNumber)) return null;

  // Deliberately retain only a source class and numeric position. Function and path text are
  // untrusted stack input, so they are never serialized into diagnostics.
  return `frame: ${source} line:${lineNumber} column:${columnNumber}`;
}

function formatSafeStackFrames(error: Error): string[] {
  const stack = safelyRead(() => error.stack);
  if (typeof stack !== "string") return [`stack.frames: ${STACK_FRAMES_UNAVAILABLE}`];

  const frames: string[] = [];
  const lines = stack.split(/\r?\n/, MAX_STACK_LINES);
  for (const line of lines.slice(1)) {
    const frame = formatStackFrame(line);
    if (frame) frames.push(frame);
    if (frames.length === MAX_STACK_FRAMES) break;
  }

  return frames.length > 0 ? ["stack.frames:", ...frames] : [`stack.frames: ${STACK_FRAMES_UNAVAILABLE}`];
}

export function formatMainProcessErrorRecord(input: MainProcessErrorRecordInput): string {
  const lines = [
    RECORD_DELIMITER,
    `timestamp: ${safeTimestamp(input.timestamp)}`,
    `event: ${safeEventKind(input.eventKind)}`,
    `pid: ${safePid(input.pid)}`,
    `appVersion: ${safeAppVersion(input.appVersion)}`,
  ];

  if (input.reason instanceof Error) {
    const error = input.reason;
    lines.push(
      `error.name: ${safeErrorName(safelyRead(() => error.name))}`,
      ...formatSafeStackFrames(error),
    );
  } else {
    lines.push("reason: [non-Error thrown value]");
  }

  lines.push(RECORD_DELIMITER, "");
  return lines.join("\n");
}

function appendMainProcessErrorRecord(logPath: string, record: string): void {
  fs.appendFileSync(logPath, record, "utf8");
}

export function registerMainProcessErrorDiagnostics(options: MainProcessErrorDiagnosticOptions): void {
  const processRef = options.processRef ?? process;
  const appendRecord = options.appendRecord ?? appendMainProcessErrorRecord;

  const record = (eventKind: MainProcessErrorEventKind, reason: unknown): void => {
    try {
      appendRecord(options.getLogPath(), formatMainProcessErrorRecord({
        timestamp: new Date().toISOString(),
        eventKind,
        pid: processRef.pid,
        appVersion: safelyRead(options.getAppVersion) as string,
        reason,
      }));
    } catch {
      // Diagnostics must never change the process's native exception behavior.
    }
  };

  try {
    processRef.on("uncaughtExceptionMonitor", (error) => {
      record("uncaughtExceptionMonitor", error);
    });
  } catch {
    // Do not allow a diagnostic registration failure to affect startup.
  }
}

import { describe, expect, it, vi } from "vitest";
import {
  formatMainProcessErrorRecord,
  registerMainProcessErrorDiagnostics,
} from "../../electron/main-process-errors.ts";

describe("formatMainProcessErrorRecord", () => {
  it("stores safe metadata and normalized application and Node stack frames", () => {
    const error = new TypeError("upstream timed out");
    error.stack = [
      "TypeError: upstream timed out",
      "    at proxy (file:///C:/vyce-proxy/electron/main.ts?token=location-secret#fragment:42:7)",
      "    at processTicksAndRejections (node:internal/process/task_queues:95:5)",
    ].join("\n");

    const record = formatMainProcessErrorRecord({
      timestamp: "2026-07-24T12:34:56.000Z",
      eventKind: "uncaughtExceptionMonitor",
      pid: 4242,
      appVersion: "1.0.0",
      reason: error,
    });

    expect(record).toContain("timestamp: 2026-07-24T12:34:56.000Z");
    expect(record).toContain("event: uncaughtExceptionMonitor");
    expect(record).toContain("pid: 4242");
    expect(record).toContain("appVersion: 1.0.0");
    expect(record).toContain("error.name: TypeError");
    expect(record).toContain("stack.frames:");
    expect(record).toContain("frame: application line:42 column:7");
    expect(record).toContain("frame: node line:95 column:5");
    expect(record).not.toContain("upstream timed out");
    expect(record).not.toContain("main.ts");
    expect(record).not.toContain("processTicksAndRejections");
    expect(record).not.toContain("location-secret");
    expect(record).toMatch(/^-{72}\n[\s\S]*-{72}\n$/);
  });

  it("uses a minimal safe description for non-Error thrown values", () => {
    const thrownValue = {
      message: "request failed",
      headers: { authorization: "Bearer secret" },
      body: { apiKey: "sk-secret" },
    };

    const record = formatMainProcessErrorRecord({
      timestamp: "2026-07-24T12:34:56.000Z",
      eventKind: "uncaughtExceptionMonitor",
      pid: 4242,
      appVersion: "unavailable",
      reason: thrownValue,
    });

    expect(record).toContain("reason: [non-Error thrown value]");
    expect(record).not.toContain("request failed");
    expect(record).not.toContain("Bearer secret");
    expect(record).not.toContain("sk-secret");
  });

  it("never writes JSON property secrets or escaped-quote secrets from Error text", () => {
    const jsonSecret = "json-property-secret";
    const escapedQuoteSecret = "escaped-quote-secret";
    const error = new Error(
      `{\"authorization\":\"Bearer ${jsonSecret}\",\"body\":\"${escapedQuoteSecret}\"}`,
    );
    error.name = `RequestError-${jsonSecret}`;
    error.stack = [
      `RequestError: {\\\"cookie\\\":\\\"${escapedQuoteSecret}\\\"}`,
      "    at sendRequest (C:\\vyce-proxy\\src\\proxy\\upstream.ts:88:13)",
    ].join("\n");

    const record = formatMainProcessErrorRecord({
      timestamp: "2026-07-24T12:34:56.000Z",
      eventKind: "uncaughtExceptionMonitor",
      pid: 4242,
      appVersion: "1.0.0",
      reason: error,
    });

    expect(record).toContain("error.name: [unavailable]");
    expect(record).toContain("frame: application line:88 column:13");
    expect(record).not.toContain(jsonSecret);
    expect(record).not.toContain(escapedQuoteSecret);
    expect(record).not.toContain("authorization");
    expect(record).not.toContain("cookie");
    expect(record).not.toContain("sendRequest");
    expect(record).not.toContain("upstream.ts");
  });

  it("uses safe fallbacks for invalid metadata and unknown Error names", () => {
    const error = new Error("message-secret");
    error.name = "unknown-name-secret";
    error.stack = "Error: message-secret\n    at proxy (main.ts:1:1)";

    const record = formatMainProcessErrorRecord({
      timestamp: "timestamp-secret",
      eventKind: "event-secret" as "uncaughtExceptionMonitor",
      pid: Number.NaN,
      appVersion: "version-secret",
      reason: error,
    });

    expect(record).toContain("timestamp: [unavailable]");
    expect(record).toContain("event: [unavailable]");
    expect(record).toContain("pid: [unavailable]");
    expect(record).toContain("appVersion: [unavailable]");
    expect(record).toContain("error.name: [unavailable]");
    expect(record).not.toContain("timestamp-secret");
    expect(record).not.toContain("event-secret");
    expect(record).not.toContain("version-secret");
    expect(record).not.toContain("unknown-name-secret");
    expect(record).not.toContain("message-secret");
  });

  it("omits unrecognized stack frames instead of preserving their text", () => {
    const error = new Error("message-secret");
    error.stack = "Error: message-secret\n    arbitrary-frame key=frame-secret";

    const record = formatMainProcessErrorRecord({
      timestamp: "2026-07-24T12:34:56.000Z",
      eventKind: "uncaughtExceptionMonitor",
      pid: 4242,
      appVersion: "1.0.0",
      reason: error,
    });

    expect(record).toContain("stack.frames: [stack frames unavailable]");
    expect(record).not.toContain("frame-secret");
    expect(record).not.toContain("arbitrary-frame");
  });

  it("does not coerce an Error message or stack when they cannot be read safely", () => {
    const error = new Error("boom");
    Object.defineProperty(error, "message", {
      value: {
        toString() {
          throw new Error("unrenderable message");
        },
      },
    });

    expect(() => formatMainProcessErrorRecord({
      timestamp: "2026-07-24T12:34:56.000Z",
      eventKind: "uncaughtExceptionMonitor",
      pid: 4242,
      appVersion: "1.0.0",
      reason: error,
    })).not.toThrow();

    const record = formatMainProcessErrorRecord({
      timestamp: "2026-07-24T12:34:56.000Z",
      eventKind: "uncaughtExceptionMonitor",
      pid: 4242,
      appVersion: "1.0.0",
      reason: error,
    });

    expect(record).toContain("stack.frames: [stack frames unavailable]");
  });
});

describe("registerMainProcessErrorDiagnostics", () => {
  it("appends monitor records to the supplied user-data log path", () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const appendRecord = vi.fn();
    const processRef = {
      pid: 4242,
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        handlers.set(event, listener);
        return processRef;
      }),
    };

    registerMainProcessErrorDiagnostics({
      processRef: processRef as unknown as NodeJS.Process,
      getLogPath: () => "C:/userData/main-process-errors.log",
      getAppVersion: () => "1.0.0",
      appendRecord,
    });
    handlers.get("uncaughtExceptionMonitor")!(new Error("boom"));

    expect(appendRecord).toHaveBeenCalledWith(
      "C:/userData/main-process-errors.log",
      expect.stringContaining("event: uncaughtExceptionMonitor"),
    );
  });

  it("registers only uncaughtExceptionMonitor and absorbs append failures", () => {
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const processRef = {
      pid: 4242,
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        handlers.set(event, listener);
        return processRef;
      }),
    };

    registerMainProcessErrorDiagnostics({
      processRef: processRef as unknown as NodeJS.Process,
      getLogPath: () => "C:/test/main-process-errors.log",
      getAppVersion: () => "1.0.0",
      appendRecord: () => {
        throw new Error("disk unavailable");
      },
    });

    expect(processRef.on).toHaveBeenCalledTimes(1);
    expect(processRef.on).toHaveBeenCalledWith("uncaughtExceptionMonitor", expect.any(Function));
    expect(processRef.on).not.toHaveBeenCalledWith("unhandledRejection", expect.any(Function));
    expect(() => handlers.get("uncaughtExceptionMonitor")!(new Error("boom"))).not.toThrow();
  });
});

import { randomUUID } from "node:crypto";

type LogLevel = "error" | "warn" | "info";
type LogFields = Record<string, unknown>;

const sensitiveKey = /password|secret|token|authorization|cookie|email|phone|otp|code|credential|api.?key|webhook|body|query|params|address|name|stem|explanation|content|payment|card/i;
const sensitiveText = /\b(?:Bearer\s+)?[A-Za-z0-9_-]{32,}\b|\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b|\b\d{6}\b/gi;

function safeValue(value: unknown, key = "", seen = new WeakSet<object>()): unknown {
  if (sensitiveKey.test(key)) return "[REDACTED]";
  if (value instanceof Error) {
    // Error messages and stacks frequently embed SQL values, request data, or secrets.
    return { name: value.name, message: "[REDACTED]", stack: value.stack ? "[REDACTED]" : undefined };
  }
  if (typeof value === "string") return value.replace(sensitiveText, "[REDACTED]").slice(0, 1000);
  if (typeof value === "number" || typeof value === "boolean" || value == null) return value;
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.slice(0, 20).map(item => safeValue(item, key, seen));
  return Object.fromEntries(Object.entries(value).slice(0, 50).map(([k, v]) => [k, safeValue(v, k, seen)]));
}

function write(level: LogLevel, event: string, fields: LogFields = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    event: safeValue(event),
    ...safeValue(fields) as LogFields,
  };
  const line = JSON.stringify(entry);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.info(line);
}

export const logger = {
  error(event: string, fields?: LogFields) { write("error", event, fields); },
  warn(event: string, fields?: LogFields) { write("warn", event, fields); },
  info(event: string, fields?: LogFields) { write("info", event, fields); },
  exception(event: string, error: unknown, fields: LogFields = {}) {
    write("error", event, { ...fields, errorName: error instanceof Error ? error.name : "UnknownError", error });
  },
};

export function requestId(): string { return randomUUID(); }

export interface Logger {
  info(message: string, extra?: Record<string, unknown>): void;
  error(message: string, extra?: Record<string, unknown>): void;
}

const SECRET_KEYS = new Set([
  "authorization",
  "auth",
  "token",
  "secret",
  "password",
  "notion_api_token",
  "webhook_secret",
  "idempotency-key",
]);

export function redact(text: string, secrets: readonly string[]): string {
  let out = text.replace(/(Bearer\s+)\S+/gi, "$1[redacted]");
  for (const secret of secrets) {
    if (secret.length < 6) continue;
    out = out.split(secret).join("[redacted]");
  }
  return out;
}

function sanitizeExtra(extra: Record<string, unknown> | undefined, secrets: readonly string[]): string {
  if (!extra) return "";
  const clean: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(extra)) {
    if (SECRET_KEYS.has(key.toLowerCase())) {
      clean[key] = "[redacted]";
      continue;
    }
    clean[key] = typeof value === "string" ? redact(value, secrets) : value;
  }
  return ` ${redact(JSON.stringify(clean), secrets)}`;
}

export function createLogger(write: (line: string) => void, secrets: readonly string[] = []): Logger {
  const emit = (level: string, message: string, extra?: Record<string, unknown>) => {
    const line = redact(`${new Date().toISOString()} ${level} ${message}${sanitizeExtra(extra, secrets)}`, secrets);
    write(`${line}\n`);
  };
  return {
    info: (message, extra) => emit("info", message, extra),
    error: (message, extra) => emit("error", message, extra),
  };
}

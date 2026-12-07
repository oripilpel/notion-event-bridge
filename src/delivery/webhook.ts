import { redact } from "../log.js";
import type { BridgeEvent } from "../types.js";

export interface DeliverySuccess {
  ok: true;
  status: number;
}

export interface DeliveryFailure {
  ok: false;
  status: number | null;
  error: string;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * POST the event JSON. Redirects are not followed, so the bearer token stays
 * on WEBHOOK_URL. HTTP 409 is treated as already accepted.
 */
export async function postWebhook(
  event: BridgeEvent,
  options: {
    url: string;
    secret: string;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
  },
): Promise<DeliverySuccess | DeliveryFailure> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(options.url, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${options.secret}`,
        "Idempotency-Key": event.id,
      },
      body: JSON.stringify(event),
      signal: controller.signal,
    });
    if ((response.status >= 200 && response.status < 300) || response.status === 409) {
      return { ok: true, status: response.status };
    }
    const body = await readBody(response);
    return {
      ok: false,
      status: response.status,
      error: redact(`HTTP ${response.status} ${body}`.trim(), [options.secret]).slice(0, 500),
    };
  } catch (err) {
    const message = err instanceof Error ? (err.name === "AbortError" ? "timeout" : err.message) : "request failed";
    return { ok: false, status: null, error: redact(message, [options.secret]).slice(0, 500) };
  } finally {
    clearTimeout(timer);
  }
}

async function readBody(response: Response): Promise<string> {
  try {
    return (await response.text()).slice(0, 300);
  } catch {
    return "";
  }
}

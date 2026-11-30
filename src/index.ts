import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

export const VERSION = "0.1.0";

export interface ClientOptions {
  endpoint?: string;
  environment?: string;
  serverVersion?: string;
  timeoutMs?: number;
  maxEvents?: number;
  maxBufferBytes?: number;
  allowHttp?: boolean;
}

export interface Metadata {
  transport?: "stdio" | "streamable_http" | "sse" | "other";
  client_name?: string;
  client_version?: string;
  server_version?: string;
  server_build?: string;
  environment?: string;
  mcp_protocol_version?: string;
  session_id?: string;
  mcp_user_id?: string;
}

export type ErrorCategory = "jsonrpc_error" | "tool_error" | "execution_error" | "other";
export type UnknownReason = "observation_timeout" | "connection_lost" | "cancelled" | "shutdown" | "other";
export type FlushReason =
  | "accepted"
  | "empty"
  | "flush_in_progress"
  | "unauthorized"
  | "forbidden"
  | "rate_limited"
  | "unavailable"
  | "redirect_rejected"
  | "rejected"
  | "network_error"
  | "response_too_large"
  | "invalid_acknowledgement";

export interface FlushResult {
  accepted: number;
  dropped: number;
  reason: FlushReason;
}

export interface Stats {
  queued: number;
  buffer_bytes: number;
  accepted: number;
  dropped: Record<string, number>;
}

type Event = Record<string, string | number>;

const STRING_LIMITS: Record<string, number> = {
  client_name: 128,
  client_version: 128,
  server_version: 128,
  server_build: 128,
  environment: 64,
  mcp_protocol_version: 32,
  session_id: 128,
  mcp_user_id: 128,
};
const TRANSPORTS = ["stdio", "streamable_http", "sse", "other"];
const ERRORS = ["jsonrpc_error", "tool_error", "execution_error", "other"];
const UNKNOWN_REASONS = ["observation_timeout", "connection_lost", "cancelled", "shutdown", "other"];

function validString(value: unknown, limit: number): value is string {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    value.length <= limit * 2 &&
    [...value].length <= limit &&
    !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value)
  );
}

/** A bounded server-side telemetry buffer. The counter key must never be exposed to browsers. */
export class Client {
  #apiKey: string;
  #endpoint: string;
  #timeout: number;
  #maxEvents: number;
  #maxBytes: number;
  #defaults: Event = {};
  #prefix: string;
  #events: string[] = [];
  #bytes: number;
  #accepted = 0;
  #dropped: Record<string, number> = {};
  #flushing = false;

  constructor(apiKey: string, options: ClientOptions = {}) {
    if (!validString(apiKey, 128) || !/^[A-Za-z0-9_-]{32,128}$/.test(apiKey)) {
      throw new TypeError("A valid counter key is required.");
    }
    const endpoint = options.endpoint ?? "https://metrix.mcpstat.com/v1/events";
    if (!validString(endpoint, 2048)) {
      throw new TypeError("Invalid Metrix endpoint.");
    }
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new TypeError("Invalid Metrix endpoint.");
    }
    if (
      !(options.allowHttp === true ? ["https:", "http:"] : ["https:"]).includes(url.protocol) ||
      !url.hostname ||
      url.username ||
      url.password ||
      /^https?:\/\/[^/]*@/i.test(endpoint) ||
      endpoint.includes("?") ||
      endpoint.includes("#")
    ) {
      throw new TypeError("Use an absolute HTTPS endpoint without credentials, query, or fragment.");
    }
    const timeout = options.timeoutMs ?? 5000;
    const maxEvents = options.maxEvents ?? 100;
    const maxBytes = options.maxBufferBytes ?? 262144;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 5000) {
      throw new TypeError("timeoutMs must be an integer between 1 and 5000.");
    }
    if (!Number.isInteger(maxEvents) || maxEvents < 1 || maxEvents > 500) {
      throw new TypeError("maxEvents must be an integer between 1 and 500.");
    }
    if (!Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > 1048576) {
      throw new TypeError("maxBufferBytes must be an integer between 1024 and 1048576.");
    }
    for (const [field, value] of [
      ["environment", options.environment],
      ["server_version", options.serverVersion],
    ] as const) {
      if (value !== undefined) {
        if (!validString(value, STRING_LIMITS[field])) {
          throw new TypeError(`Invalid ${field}.`);
        }
        this.#defaults[field] = value;
      }
    }
    this.#apiKey = apiKey;
    this.#endpoint = url.href;
    this.#timeout = timeout;
    this.#maxEvents = maxEvents;
    this.#maxBytes = maxBytes;
    this.#prefix =
      JSON.stringify({
        schema_version: 2,
        sender_name: "mcpstat-typescript",
        sender_version: VERSION,
      }).slice(0, -1) + ',"events":[';
    this.#bytes = Buffer.byteLength(this.#prefix) + 2;
  }

  toolCall(toolName: string, metadata: Metadata = {}): Observation {
    const discard = () => this.#drop("invalid_event");
    let event: Event | undefined;
    try {
      if (!validString(toolName, 256) || !metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        throw new TypeError("Invalid metadata.");
      }
      const validated: Event = {};
      for (const [field, value] of Object.entries(metadata)) {
        if (value === undefined && (field === "transport" || Object.hasOwn(STRING_LIMITS, field))) {
          continue;
        }
        const valid =
          field === "transport"
            ? typeof value === "string" && TRANSPORTS.includes(value)
            : Object.hasOwn(STRING_LIMITS, field) && validString(value, STRING_LIMITS[field]);
        if (!valid) {
          throw new TypeError("Invalid metadata.");
        }
        validated[field] = value;
      }
      event = {
        ...validated,
        ...this.#defaults,
        event_id: randomUUID(),
        started_at: new Date().toISOString(),
        mcp_method: "tools/call",
        tool_name: toolName,
      };
    } catch {
      this.#drop("invalid_metadata");
    }
    return new Observation(event, (completed) => this.#record(completed), discard);
  }

  stats(): Stats {
    return {
      queued: this.#events.length,
      buffer_bytes: this.#events.length ? this.#bytes : 0,
      accepted: this.#accepted,
      dropped: { ...this.#dropped },
    };
  }

  async flush(): Promise<FlushResult> {
    if (this.#flushing) {
      return { accepted: 0, dropped: 0, reason: "flush_in_progress" };
    }
    if (this.#events.length === 0) {
      return { accepted: 0, dropped: 0, reason: "empty" };
    }
    const events = this.#events;
    this.#events = [];
    this.#bytes = Buffer.byteLength(this.#prefix) + 2;
    this.#flushing = true;
    let reason: FlushReason = "network_error";
    try {
      const response = await fetch(this.#endpoint, {
        method: "POST",
        body: this.#prefix + events.join(",") + "]}",
        headers: {
          Authorization: "Bearer " + this.#apiKey,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        redirect: "manual",
        signal: AbortSignal.timeout(this.#timeout),
      });
      if (response.status !== 202) {
        if (response.status === 401) {
          reason = "unauthorized";
        } else if (response.status === 403) {
          reason = "forbidden";
        } else if (response.status === 429) {
          reason = "rate_limited";
        } else if (response.status >= 500) {
          reason = "unavailable";
        } else if (response.status >= 300 && response.status < 400) {
          reason = "redirect_rejected";
        } else {
          reason = "rejected";
        }
        await response.body?.cancel();
      } else {
        const reader = response.body?.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        reason = "invalid_acknowledgement";
        if (reader) {
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                break;
              }
              size += value.byteLength;
              if (size > 16384) {
                reason = "response_too_large";
                break;
              }
              chunks.push(value);
            }
          } finally {
            await reader.cancel();
          }
        }
        if (reason !== "response_too_large") {
          let ack: unknown;
          try {
            ack = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
          } catch {
            ack = undefined;
          }
          if (
            ack !== null &&
            typeof ack === "object" &&
            "accepted" in ack &&
            ack.accepted === events.length &&
            "batch_id" in ack &&
            validString(ack.batch_id, 128) &&
            Buffer.byteLength(ack.batch_id) <= 128
          ) {
            reason = "accepted";
          }
        }
      }
    } catch {
      reason = "network_error";
    } finally {
      this.#flushing = false;
    }
    const result: FlushResult =
      reason === "accepted"
        ? { accepted: events.length, dropped: 0, reason }
        : { accepted: 0, dropped: events.length, reason };
    this.#accepted += result.accepted;
    if (result.dropped) {
      this.#drop(reason, result.dropped);
    }
    return result;
  }

  #drop(reason: string, count = 1): void {
    this.#dropped[reason] = (this.#dropped[reason] ?? 0) + count;
  }

  #record(event: Event): void {
    const encoded = JSON.stringify(event);
    const size = Buffer.byteLength(encoded) + (this.#events.length ? 1 : 0);
    if (this.#events.length >= this.#maxEvents || this.#bytes + size > this.#maxBytes) {
      this.#drop("buffer_full");
      return;
    }
    this.#events.push(encoded);
    this.#bytes += size;
  }
}

export class Observation {
  #event: Event | undefined;
  #record: (event: Event) => void;
  #discard: () => void;
  #started = performance.now();

  /** @internal Use Client.toolCall(). */
  constructor(event: Event | undefined, record: (event: Event) => void, discard: () => void) {
    this.#event = event;
    this.#record = record;
    this.#discard = discard;
  }

  success(counts: { result_count?: number; content_count?: number } = {}): void {
    const fields: Event = {};
    if (!counts || typeof counts !== "object" || Array.isArray(counts)) {
      this.#invalid();
      return;
    }
    for (const [field, value] of Object.entries(counts)) {
      if (value === undefined && ["result_count", "content_count"].includes(field)) {
        continue;
      }
      if (!["result_count", "content_count"].includes(field) || !Number.isSafeInteger(value) || value < 0) {
        this.#invalid();
        return;
      }
      fields[field] = value;
    }
    this.#finish("success", fields);
  }

  error(category: ErrorCategory = "tool_error", jsonrpcErrorCode?: number): void {
    if (!ERRORS.includes(category)) {
      this.#invalid();
      return;
    }
    const fields: Event = { error_category: category };
    if (jsonrpcErrorCode !== undefined) {
      if (
        category !== "jsonrpc_error" ||
        !Number.isInteger(jsonrpcErrorCode) ||
        jsonrpcErrorCode < -(2 ** 31) ||
        jsonrpcErrorCode >= 2 ** 31
      ) {
        this.#invalid();
        return;
      }
      fields.jsonrpc_error_code = jsonrpcErrorCode;
    }
    this.#finish("error", fields);
  }

  unknown(reason: UnknownReason = "other"): void {
    if (!UNKNOWN_REASONS.includes(reason)) {
      this.#invalid();
      return;
    }
    this.#finish("unknown", { outcome_reason: reason });
  }

  #invalid(): void {
    if (this.#event) {
      this.#event = undefined;
      this.#discard();
    }
  }

  #finish(outcome: string, fields: Event): void {
    if (!this.#event) {
      return;
    }
    const event = this.#event;
    this.#event = undefined;
    Object.assign(event, fields, { outcome });
    if (outcome !== "unknown") {
      event.duration_ms = Math.max(0, Math.floor(performance.now() - this.#started));
    }
    this.#record(event);
  }
}

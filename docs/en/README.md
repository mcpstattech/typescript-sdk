# MCPStat JavaScript/TypeScript SDK

A minimal server-side client for manual MCP tool-call telemetry. Install with `npm install @mcpstat/sdk`
and import `Client` from `@mcpstat/sdk`. Node.js 20+ is required. The package uses ESM and includes
TypeScript declarations; it has no runtime dependencies. Browser use and CommonJS entry points are not provided.

## Configuration

```ts
import { Client } from "@mcpstat/sdk";

const client = new Client(process.env.MCPSTAT_COUNTER_KEY ?? "", {
  environment: "production",
  serverVersion: "1.0.0",
});
```

The default endpoint is `https://metrix.mcpstat.com/v1/events`. The counter is identified by its key;
no `server_id` or `counter_id` is configured or sent. Metrix must support `schema_version = 2`.
Invalid configuration raises `TypeError` when the client is created. Do not log keys or configuration contents.
Keep counter keys on the server; never include them in browser bundles or public environment variables.
TLS uses Node.js certificate and hostname verification. For local tests, HTTP must be explicitly allowed
with `allowHttp: true`. Credentials, query strings, and fragments in the endpoint URL are rejected.

## Observing tool calls

```ts
const call = client.toolCall("search", { transport: "streamable_http" });
try {
  const results = await search(query);
  call.success({ result_count: results.length, content_count: 1 });
} catch (error) {
  call.error("execution_error");
  throw error;
}
```

Your application implements `search` and supplies `query`. You must complete observations explicitly.
`toolCall()` does not execute the tool, infer the outcome, or capture application exceptions.
Repeated completion has no effect. Incomplete observations are not sent.

Completion methods:

```ts
call.success({ result_count: 0 });
// Alternatively: call.error("tool_error");
// Or: call.error("jsonrpc_error", -32602);
// Or: call.unknown("cancelled");
```

Outcomes: `success`, `error`, `unknown`. Timestamps use UTC with millisecond precision; duration uses a monotonic clock.
Unknown outcomes have no duration. Successful calls can include `result_count` and `content_count`:
non-negative safe integers supplied by the application. Zero differs from an omitted count.
Optional fields set to `undefined` are omitted. Invalid metadata or completion fields discard only that event.
Error categories: `jsonrpc_error`, `tool_error`, `execution_error`, `other`.
Unknown reasons: `observation_timeout`, `connection_lost`, `cancelled`, `shutdown`, `other`.
A JSON-RPC error code is optional, limited to signed int32, and accepted only for `jsonrpc_error`.

Allowed metadata: `transport` (`stdio`, `streamable_http`, `sse`, `other`), `client_name`, `client_version`,
`server_version`, `server_build`, `environment`, `mcp_protocol_version`, `session_id`, `mcp_user_id`.
Configured environment/server version override per-call metadata. Unknown fields are rejected.
Supply a hash of the session ID and an opaque authorized user ID or HMAC.
Do not use access tokens, raw session secrets, IP addresses, email addresses, or names as identifiers.
This version does not accept or collect input arguments, result contents, headers, or error messages.
There are no framework adapters or automatic collection of MCP events, clients, or sessions.

## Delivery and limits

```ts
const result = await client.flush();
console.log(result.reason, result.accepted, result.dropped);
```

`flush()` returns a `Promise<FlushResult>`. Your application decides when to await it, ideally after completing
the client response. SDK delivery failures are returned as a result rather than thrown.
No background tasks, shutdown hooks, disk queues, or automatic retries are created.
Use one Client per request or execution context; do not share it across unrelated requests or worker threads.

Defaults: 100 events and 256 KiB per serialized batch including its envelope. Configure `maxEvents` (1–500)
and `maxBufferBytes` (1024–1048576) to change them. Overflow discards the new event.
The buffer is extracted and cleared before network delivery. New events collected while a flush is in progress
remain queued for the next flush. Concurrent flush calls return `flush_in_progress` without duplicating delivery.
Repeated flushes do not resend an extracted batch. Events are lost on process exit unless explicitly flushed.

`timeoutMs` defaults to 5000 and must be an integer between 1 and 5000. An abort signal covers fetching and reading
the response; this is not a hard real-time guarantee if the event loop is blocked. Redirects are not followed.
The decoded response body is limited to 16 KiB. Acceptance requires HTTP 202, a non-empty `batch_id`,
and an `accepted` count exactly matching the batch size.
`FlushResult` contains `accepted`, `dropped`, and `reason`. Reasons include `accepted`, `empty`,
`flush_in_progress`, `unauthorized`, `forbidden`, `rate_limited`, `unavailable`, `redirect_rejected`,
`rejected`, `network_error`, `response_too_large`, and `invalid_acknowledgement`.
Dropped events lack confirmation; the receiver might have accepted a batch whose acknowledgement was lost.
`client.stats()` returns queue length, byte size, accepted count, and discard counters without event contents or keys.

## Development and publishing

```sh
npm ci
npm run check
npm test
npm pack --dry-run
```

Tests use a local HTTP/TLS receiver and synthetic keys. No production telemetry is sent.
CI runs checks, tests, and package installation on Node.js 20, 22, 24, and 26.
Publish a release manually after checks pass using `npm publish --access public` from an authorized npm account.
No npm credentials are stored in the repository. The package version and exported `VERSION` must match.
The package uses the [MIT license](../../LICENSE).

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { inspect } from "node:util";

import { Client, VERSION } from "../dist/index.js";

let server;
let base;
let received = [];

async function receive(request, response) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks);
  const payload = JSON.parse(raw);
  received.push({ path: request.url, headers: request.headers, payload, bytes: raw.length });
  const code =
    {
      "/redirect": 302,
      "/unauthorized": 401,
      "/forbidden": 403,
      "/rate": 429,
      "/unavailable": 503,
      "/invalid": 422,
    }[request.url] ?? 202;
  let body = JSON.stringify({ accepted: payload.events.length, batch_id: "1-0" });
  if (request.url === "/bad_ack") {
    body = '{"accepted":true,"batch_id":"1-0"}';
  } else if (request.url === "/bad_json") {
    body = "invalid json";
  } else if (request.url === "/oversized") {
    body = "x".repeat(16385);
  }
  if (request.url === "/slow" || request.url === "/delayed") {
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  response.writeHead(code, { "Content-Type": "application/json", Location: "/accepted" });
  response.end(body);
}

before(async () => {
  server = createServer((req, res) => {
    receive(req, res).catch(() => res.destroy());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  received = [];
});

function client(path = "/accepted", options = {}) {
  return new Client("k".repeat(32), { endpoint: base + path, allowHttp: true, ...options });
}

test("success, errors, unknown outcomes, and idempotent completion", async () => {
  const sdk = client("/accepted", { environment: "test" });
  const call = sdk.toolCall("search", { transport: "stdio", client_name: "test-client" });
  call.success({ result_count: 0, content_count: 1 });
  call.error();
  sdk.toolCall("fail").error("jsonrpc_error", -32602);
  sdk.toolCall("unknown").unknown("cancelled");
  assert.deepEqual(await sdk.flush(), { accepted: 3, dropped: 0, reason: "accepted" });
  assert.equal((await sdk.flush()).reason, "empty");
  assert.equal(received.length, 1);
  const { headers, payload } = received[0];
  assert.equal(headers.authorization, "Bearer " + "k".repeat(32));
  assert.equal(payload.schema_version, 2);
  assert.equal(payload.sender_version, VERSION);
  assert.equal(Object.hasOwn(payload, "server_id"), false);
  assert.equal(Object.hasOwn(payload, "counter_id"), false);
  const [success, error, unknown] = payload.events;
  assert.equal(new Set(payload.events.map((event) => event.event_id)).size, 3);
  assert.match(success.started_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.equal(success.environment, "test");
  assert.equal(success.result_count, 0);
  assert.ok(Number.isInteger(success.duration_ms));
  assert.equal(error.jsonrpc_error_code, -32602);
  assert.equal(Object.hasOwn(unknown, "duration_ms"), false);
  assert.equal(sdk.stats().accepted, 3);
});

test("unsupported metadata and unsafe counts discard only their own events", () => {
  const sdk = client();
  for (const metadata of [
    { input_arguments: {} },
    { api_key: "private-key" },
    { client_name: "bad\nname" },
    { transport: [] },
    { client_name: "\ud800" },
    null,
  ]) {
    sdk.toolCall("search", metadata).success();
  }
  for (const count of [true, -1, "1", NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    sdk.toolCall("search").success({ result_count: count });
  }
  sdk.toolCall("search").error("jsonrpc_error", 2 ** 31);
  sdk.toolCall("search").unknown("private-message");
  sdk.toolCall("search").success();
  assert.equal(sdk.stats().queued, 1);
  assert.deepEqual(sdk.stats().dropped, { invalid_metadata: 6, invalid_event: 8 });
  const stats = sdk.stats();
  stats.dropped.invalid_event = 999;
  assert.equal(sdk.stats().dropped.invalid_event, 8);
  assert.equal(inspect(sdk).includes("k".repeat(32)), false);
});

test("event and byte limits include the serialized envelope and UTF-8 bytes", async () => {
  const sdk = client("/accepted", { maxEvents: 1 });
  sdk.toolCall("first").success();
  sdk.toolCall("second").success();
  assert.equal(sdk.stats().dropped.buffer_full, 1);
  const size = sdk.stats().buffer_bytes;
  await sdk.flush();
  assert.equal(received[0].bytes, size);
  const small = client("/accepted", { maxBufferBytes: 1024 });
  small.toolCall("🦄".repeat(256)).success();
  assert.equal(small.stats().queued, 0);
  assert.equal(small.stats().dropped.buffer_full, 1);
  sdk.toolCall("x".repeat(257)).success();
  assert.equal(sdk.stats().dropped.invalid_metadata, 1);
});

test("HTTP errors, redirects, and invalid acknowledgements are not retried", async () => {
  for (const [path, reason] of Object.entries({
    "/redirect": "redirect_rejected",
    "/unauthorized": "unauthorized",
    "/forbidden": "forbidden",
    "/rate": "rate_limited",
    "/unavailable": "unavailable",
    "/invalid": "rejected",
    "/bad_ack": "invalid_acknowledgement",
    "/bad_json": "invalid_acknowledgement",
    "/oversized": "response_too_large",
  })) {
    const before = received.length;
    const sdk = client(path);
    sdk.toolCall("search").success();
    assert.deepEqual(await sdk.flush(), { accepted: 0, dropped: 1, reason }, path);
    assert.equal((await sdk.flush()).reason, "empty");
    assert.equal(received.length, before + 1);
    assert.equal(sdk.stats().dropped[reason], 1);
  }
});

test("a timeout discards the extracted batch without throwing", async () => {
  const sdk = client("/slow", { timeoutMs: 30 });
  sdk.toolCall("search").success();
  assert.deepEqual(await sdk.flush(), { accepted: 0, dropped: 1, reason: "network_error" });
  assert.equal(sdk.stats().queued, 0);
});

test("concurrent flushes do not duplicate events and new calls remain queued", async () => {
  const sdk = client("/delayed");
  sdk.toolCall("first").success();
  const pending = sdk.flush();
  sdk.toolCall("second").success();
  assert.deepEqual(await sdk.flush(), { accepted: 0, dropped: 0, reason: "flush_in_progress" });
  assert.equal((await pending).accepted, 1);
  assert.equal(sdk.stats().queued, 1);
  assert.equal((await sdk.flush()).accepted, 1);
  assert.equal(received.length, 2);
  assert.equal(received[0].payload.events[0].tool_name, "first");
  assert.equal(received[1].payload.events[0].tool_name, "second");
});

test("real TLS rejects an untrusted certificate before sending credentials", async () => {
  const directory = mkdtempSync(join(tmpdir(), "mcpstat-typescript-tls-"));
  const cert = join(directory, "certificate.pem");
  const key = join(directory, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
    ],
    { stdio: "ignore" },
  );
  let requests = 0;
  const tls = createTlsServer({ cert: readFileSync(cert), key: readFileSync(key) }, (_req, res) => {
    requests++;
    res.end();
  });
  await new Promise((resolve) => tls.listen(0, "127.0.0.1", resolve));
  try {
    const sdk = new Client("k".repeat(32), { endpoint: `https://127.0.0.1:${tls.address().port}/events` });
    sdk.toolCall("search").success();
    assert.equal((await sdk.flush()).reason, "network_error");
    assert.equal(requests, 0);
  } finally {
    tls.closeAllConnections();
    await new Promise((resolve) => tls.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
});

test("invalid configuration is rejected before any observation", () => {
  for (const options of [
    { endpoint: "http://example.com" },
    { endpoint: "https://user:secret@example.com" },
    { endpoint: "https://example.com?secret=x" },
    { endpoint: "https://example.com#fragment" },
    { endpoint: "not-a-url" },
    { timeoutMs: NaN },
    { timeoutMs: true },
    { maxEvents: true },
    { maxBufferBytes: 1023 },
    { environment: "bad\nname" },
  ]) {
    assert.throws(() => new Client("k".repeat(32), options), TypeError);
  }
  assert.throws(() => new Client("bad-key"), TypeError);
  assert.throws(() => new Client("k".repeat(32) + "\n"), TypeError);
});

test("optional undefined fields are omitted and package version matches the SDK", async () => {
  const sdk = client();
  sdk.toolCall("search", { client_name: undefined }).success({ result_count: undefined });
  assert.equal((await sdk.flush()).accepted, 1);
  assert.equal(Object.hasOwn(received[0].payload.events[0], "client_name"), false);
  assert.equal(Object.hasOwn(received[0].payload.events[0], "result_count"), false);
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.version, VERSION);
});

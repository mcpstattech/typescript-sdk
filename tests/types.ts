import { Client, type FlushResult, type Metadata } from "../src/index.js";

const client = new Client("k".repeat(32), { environment: "test", timeoutMs: 1000 });
const metadata: Metadata = { transport: "streamable_http", mcp_user_id: "opaque-id" };
const call = client.toolCall("search", metadata);
call.success({ result_count: 0, content_count: 1 });
client.toolCall("fail").error("jsonrpc_error", -32602);
client.toolCall("unknown").unknown("cancelled");
const result: Promise<FlushResult> = client.flush();
void result;
// @ts-expect-error Arguments are not collected by this version.
client.toolCall("search", { input_arguments: {} });
// @ts-expect-error Counts are numbers, never strings.
call.success({ result_count: "1" });
// @ts-expect-error Error messages are not telemetry categories.
call.error("private-error-message");

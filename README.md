# MCPStat JavaScript/TypeScript SDK

JavaScript/TypeScript SDK for MCPStat telemetry.

## Installation

```sh
npm install @mcpstat/sdk
```

Requires Node.js 20+. ESM with TypeScript declarations; no runtime dependencies.
Use this package on the server. Never expose the counter key in browser code.

## Quick start

```js
import { Client } from "@mcpstat/sdk";

const client = new Client(process.env.MCPSTAT_COUNTER_KEY ?? "", {
  environment: "production",
});
const call = client.toolCall("search", { transport: "streamable_http" });

try {
  const results = await search(query);
  call.success({ result_count: results.length });
} catch (error) {
  call.error("execution_error");
  throw error;
} finally {
  // Choose an application boundary, ideally after responding to the MCP client.
  await client.flush();
}
```

`search` and `query` belong to your application. `flush()` performs an asynchronous HTTP request;
it does not create a background job or automatically hook into your MCP server.

## Documentation

- [English](https://github.com/mcpstattech/typescript-sdk/blob/main/docs/en/README.md)
- [Русский](https://github.com/mcpstattech/typescript-sdk/blob/main/docs/ru/README.md)

## License

[MIT](https://github.com/mcpstattech/typescript-sdk/blob/main/LICENSE).

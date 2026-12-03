/* The demo CLI where Node can't find the optional MCP peer. */
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith("@modelcontextprotocol/server")) return next(specifier, context);
    const message = `Cannot find package '@modelcontextprotocol/server' imported from ${context.parentURL}`;
    throw Object.assign(new Error(message), {
      code: "ERR_MODULE_NOT_FOUND",
    });
  },
});

const { runCli } = await import("../../src/cli.ts");
const { demoTools } = await import("./demo.ts");

await runCli({
  name: "demo",
  version: "1.2.3",
  description: "Demo tools",
  tools: demoTools,
  mcp: true,
});

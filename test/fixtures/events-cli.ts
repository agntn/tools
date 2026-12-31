import { runCli } from "../../src/cli.ts";
import { createEventExtensions, defineEvent } from "../../src/events.ts";
import { Type } from "../../src/index.ts";
import { echo, serverInfo } from "./demo.ts";

const comment = defineEvent({
  name: "issue.comment",
  description: "A new comment on an issue.",
  history: "replayable",
  input: Type.Object({ issue: Type.Integer({ minimum: 1 }) }),
  payload: Type.Object({ body: Type.String() }),
  check({ issue }, { cursor }) {
    if (cursor === null) return { events: [], cursor: "10", nextPollMs: 5 };
    if (cursor === "12") return { events: [], cursor };
    if (cursor === "11") {
      return { events: [{ eventId: `${issue}:12`, data: { body: "Second" } }], cursor: "12" };
    }
    if (cursor !== "10") return { events: [], cursor: "10", truncated: true, hasMore: true };
    return {
      events: [{ eventId: `${issue}:11`, data: { body: "First" } }],
      cursor: "11",
      hasMore: true,
      nextPollMs: 60_000,
    };
  },
});

export function commentExtensions() {
  return createEventExtensions([comment], { checkIntervalMs: 5 });
}

if (import.meta.main) {
  await runCli({
    ...serverInfo,
    tools: [echo],
    mcp: { ...serverInfo, extensions: commentExtensions() },
  });
}

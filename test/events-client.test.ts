import { InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vite-plus/test";

import type { EventContext, OmpEventHost } from "../src/event-host.ts";
import { createEventExtensions, defineEvent } from "../src/events.ts";
import { registerOmpEvents, registerPiEvents } from "../src/events-client.ts";
import { Type } from "../src/index.ts";
import { createMcpServer } from "../src/mcp.ts";
import { serveStdio } from "../src/stdio.ts";
import { echo, serverInfo } from "./fixtures/demo.ts";

function forum() {
  const comments: string[] = [];
  const cursors: (string | null)[] = [];
  const servers: { close: () => Promise<void> }[] = [];
  const event = defineEvent({
    name: "issue.comment",
    description: "New comments",
    history: "replayable",
    input: Type.Object({ issue: Type.Integer(), privateFilter: Type.String() }),
    payload: Type.Object({ url: Type.String() }),
    check({ issue }, { cursor }) {
      cursors.push(cursor);
      const start = cursor === null ? comments.length : Number(cursor);
      return {
        cursor: String(comments.length),
        events: comments
          .slice(start)
          .map((id) => ({ eventId: id, data: { url: `/issues/${issue}#${id}` } })),
      };
    },
  });
  return {
    comments,
    cursors,
    servers,
    options: {
      namespace: "forum",
      resolve: (id: string) => ({
        name: event.name,
        arguments: { issue: Number(id), privateFilter: "not-for-the-log" },
      }),
      transport() {
        const [reader, writer] = InMemoryTransport.createLinkedPair();
        const extensions = createEventExtensions([event], { checkIntervalMs: 10 });
        servers.push(
          serveStdio(() => createMcpServer(serverInfo, [echo], { extensions }), {
            transport: writer,
          }),
        );
        return reader;
      },
    },
  };
}

function session() {
  const handlers = new Map<string, (event: unknown, ctx: EventContext) => void | Promise<void>>();
  const branch: { type: string; customType: string; data: unknown }[] = [];
  const notify = vi.fn<(text: string) => void>();
  const sendMessage = vi.fn();
  const host: OmpEventHost = {
    on(name: string, handler: (event: unknown, ctx: EventContext) => void | Promise<void>) {
      handlers.set(name, handler);
    },
    appendEntry(customType, data) {
      branch.push({ type: "custom", customType, data });
    },
    sendMessage,
  };
  const ctx: EventContext = {
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    ui: { notify },
    sessionManager: { getBranch: () => branch, getSessionId: () => "here" },
  };
  return {
    host,
    branch,
    sendMessage,
    notify,
    async emit(name: string, overrides: Partial<EventContext> = {}) {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`Missing ${name}`);
      await handler({}, { ...ctx, ...overrides });
    },
    urls: () => notify.mock.calls.map(([text]) => text).filter((text) => text.includes("/issues/")),
  };
}

describe.each([
  { name: "Pi", register: registerPiEvents },
  { name: "OMP", register: registerOmpEvents },
])("$name", ({ register }) => {
  it("closes a transport that arrives after unfollowing", async () => {
    const s = session();
    const [reader, writer] = InMemoryTransport.createLinkedPair();
    const closed = vi.fn();
    writer.onclose = closed;
    const opened = Promise.withResolvers<InMemoryTransport>();
    const watches = register(s.host, { ...forum().options, transport: () => opened.promise });
    await s.emit("session_start");
    watches.subscribe("42");
    const cancelled = watches.unsubscribe("42");
    opened.resolve(reader);
    await cancelled;
    expect(closed).toHaveBeenCalledOnce();
    expect(s.notify).not.toHaveBeenCalled();
  });

  it("changes delivery on the same watch and remembers it across a branch switch", async ({
    onTestFinished,
  }) => {
    const s = session();
    const f = forum();
    const watches = register(s.host, f.options);
    onTestFinished(() => s.emit("session_shutdown"));
    await s.emit("session_start");
    watches.subscribe("42");
    await vi.waitFor(() => expect(f.cursors).toContain("0"));
    watches.subscribe("42", "wake");
    expect(f.servers).toHaveLength(1);
    await s.emit(register === registerOmpEvents ? "session_switch" : "session_tree", {
      isIdle: () => false,
    });
    f.comments.push("busy");
    await vi.waitFor(() => expect(s.sendMessage).toHaveBeenCalledOnce());
    expect(s.sendMessage.mock.calls[0]?.[1]).toEqual({ triggerTurn: true, deliverAs: "followUp" });
  });
  it("resumes just this branch, skips replays and forgets a cancelled subscription", async ({
    onTestFinished,
  }) => {
    const s = session();
    const f = forum();
    const watches = register(s.host, f.options);
    onTestFinished(() => s.emit("session_shutdown"));
    await s.emit("session_start");
    watches.subscribe("42");
    await vi.waitFor(() => expect(f.cursors).toContain("0"));
    f.comments.push("first");
    await vi.waitFor(() => expect(s.urls()[0]).toContain("/issues/42#first"));
    await s.emit("session_shutdown");
    const serialized = JSON.stringify(s.branch);
    expect(serialized).not.toContain("not-for-the-log");
    expect(serialized).not.toContain("/issues/");
    const entries = s.branch.splice(0);
    await s.emit("session_start");
    expect(f.servers).toHaveLength(1);
    f.comments.push("first", "second");
    f.cursors.length = 0;
    s.branch.push(...entries);
    await s.emit("session_tree");
    await vi.waitFor(() => expect(s.urls()[1]).toContain("/issues/42#second"));
    expect(f.cursors[0]).toBe("1");
    expect(s.urls()).toHaveLength(2);
    expect(s.sendMessage).not.toHaveBeenCalled();
    await watches.unsubscribe("42");
    await s.emit("session_tree");
    expect(f.servers).toHaveLength(2);
  });

  it("reconnects after a restart without waiting for the user to reopen the session", async ({
    onTestFinished,
  }) => {
    const s = session();
    const f = forum();
    const watches = register(s.host, f.options);
    onTestFinished(() => s.emit("session_shutdown"));
    await s.emit("session_start");
    watches.subscribe("42", "context");
    await vi.waitFor(() => expect(f.cursors).toContain("0"));
    await f.servers[0]?.close();
    f.comments.push("offline");
    await vi.waitFor(() => expect(s.sendMessage).toHaveBeenCalledOnce(), { timeout: 3000 });
    expect(s.sendMessage.mock.calls[0]?.[1]).toMatchObject({
      deliverAs: "nextTurn",
      triggerTurn: false,
    });
    expect(f.servers).toHaveLength(2);
  });

  it("never restores a wake subscription for a one-shot run", async () => {
    const s = session();
    const f = forum();
    const watches = register(s.host, f.options);
    await s.emit("session_start");
    watches.subscribe("42", "wake");
    await s.emit("session_shutdown");
    await s.emit("session_start", { mode: "print", hasUI: false });
    expect(() => watches.subscribe("42")).toThrow(/interactive/);
    expect(f.servers).toHaveLength(1);
  });
});

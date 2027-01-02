import { InMemoryTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vite-plus/test";

import type { EventContext, OmpEventHost, TurnContext } from "../src/events/host.ts";
import { createEventExtensions, defineEvent } from "../src/events.ts";
import { registerOmpEvents, registerPiEvents } from "../src/events-client.ts";
import { Type } from "../src/index.ts";
import { createMcpServer } from "../src/mcp.ts";
import { serveStdio } from "../src/stdio.ts";
import { echo, serverInfo } from "./fixtures/demo.ts";

function forum() {
  const comments: string[] = [];
  const cursors: (string | null)[] = [];
  const pages: string[][] = [];
  const access = { denied: false };
  const servers: { close: () => Promise<void> }[] = [];
  const event = defineEvent({
    name: "issue.comment",
    description: "New comments",
    history: "replayable",
    input: Type.Object({ issue: Type.Integer(), privateFilter: Type.String() }),
    payload: Type.Object({ url: Type.String() }),
    check({ issue }, { cursor }) {
      if (access.denied) return { forbidden: true };
      cursors.push(cursor);
      const start = cursor === null ? comments.length : Number(cursor);
      const page = comments.slice(start);
      pages.push(page);
      return {
        cursor: String(comments.length),
        events: page.map((id) => ({ eventId: id, data: { url: `/issues/${issue}#${id}` } })),
      };
    },
  });
  return {
    comments,
    cursors,
    pages,
    access,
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
  type Handler = (event: unknown, ctx: EventContext) => void | Promise<void> | TurnContext;
  const handlers = new Map<string, Handler>();
  const branch: {
    id: string;
    type: string;
    customType: string;
    data?: unknown;
    details?: unknown;
  }[] = [];
  let seq = 0;
  const notify = vi.fn<(text: string) => void>();
  const sendMessage = vi.fn();
  const host: OmpEventHost = {
    on(name: string, handler: Handler) {
      handlers.set(name, handler);
    },
    appendEntry(customType, data) {
      branch.push({ id: String(++seq), type: "custom", customType, data });
    },
    sendMessage,
  };
  const ctx: EventContext = {
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    ui: { notify },
    sessionManager: {
      getBranch: () => branch,
      getLeafId: () => branch.at(-1)?.id ?? null,
      getSessionId: () => "here",
    },
  };
  return {
    host,
    branch,
    sendMessage,
    notify,
    async emit(name: string, overrides: Partial<EventContext> = {}) {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`Missing ${name}`);
      const result = await handler({}, { ...ctx, ...overrides });
      if (result) {
        branch.push({ id: String(++seq), type: "custom_message", ...result.message });
        return result.message.content;
      }
      return undefined;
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
    const opening = Promise.withResolvers<void>();
    const watches = register(s.host, {
      ...forum().options,
      transport: () => {
        opening.resolve();
        return opened.promise;
      },
    });
    await s.emit("session_start");
    watches.subscribe("42");
    await opening.promise;
    await watches.unsubscribe("42");
    opened.resolve(reader);
    await vi.waitFor(() => expect(closed).toHaveBeenCalledOnce());
    expect(s.notify).not.toHaveBeenCalled();
  });

  it("releases the previous connection before reopening the branch", async ({ onTestFinished }) => {
    const s = session();
    const f = forum();
    const [reader, writer] = InMemoryTransport.createLinkedPair();
    const order: string[] = [];
    writer.onclose = () => {
      order.push("closed");
    };
    const pending = Promise.withResolvers<InMemoryTransport>();
    const watches = register(s.host, {
      ...f.options,
      transport() {
        order.push("open");
        return order.length === 1 ? pending.promise : f.options.transport();
      },
    });
    onTestFinished(async () => {
      await s.emit("session_shutdown");
    });
    await s.emit("session_start");
    watches.subscribe("42");
    await vi.waitFor(() => expect(order).toEqual(["open"]));
    const switching = s.emit("session_tree");
    pending.resolve(reader);
    await switching;
    await vi.waitFor(() => expect(f.cursors).toContain("0"));
    expect(order).toEqual(["open", "closed", "open"]);
  });

  it("stops delivery as soon as the leaf moves, even before the tree hook runs", async ({
    onTestFinished,
  }) => {
    const s = session();
    const f = forum();
    const watches = register(s.host, f.options);
    onTestFinished(async () => {
      await s.emit("session_shutdown");
    });
    await s.emit("session_start");
    watches.subscribe("42");
    await vi.waitFor(() => expect(f.cursors).toContain("0"));
    s.host.appendEntry("other-extension", {});
    f.comments.push("here");
    await vi.waitFor(() => expect(s.urls()[0]).toContain("#here"));
    const original = s.branch.splice(0);
    s.host.appendEntry("other-branch", {});
    f.comments.push("elsewhere");
    await vi.waitFor(() => expect(f.cursors).toContain("2"));
    expect(s.urls()).toHaveLength(1);
    expect(s.branch).toHaveLength(1);
    s.branch.splice(0, 1, ...original);
    await s.emit("session_tree");
    await vi.waitFor(() => expect(s.urls()[1]).toContain("#elsewhere"));
  });

  it("lets a user retry after a refusal without forgetting the cursor", async ({
    onTestFinished,
  }) => {
    const s = session();
    const f = forum();
    const watches = register(s.host, f.options);
    onTestFinished(async () => {
      await s.emit("session_shutdown");
    });
    await s.emit("session_start");
    watches.subscribe("42");
    await vi.waitFor(() => expect(f.cursors).toContain("0"));
    await s.emit("session_shutdown");
    f.access.denied = true;
    await s.emit("session_start");
    await vi.waitFor(() => expect(s.notify.mock.calls.at(-1)?.[0]).toContain("Access denied"));
    f.access.denied = false;
    f.comments.push("retry");
    watches.subscribe("42");
    await vi.waitFor(() => expect(s.urls()[0]).toContain("#retry"));
    expect(f.servers).toHaveLength(3);
  });

  it("changes delivery on the same watch and remembers it across a branch switch", async ({
    onTestFinished,
  }) => {
    const s = session();
    const f = forum();
    const watches = register(s.host, f.options);
    onTestFinished(async () => {
      await s.emit("session_shutdown");
    });
    await s.emit("session_start");
    watches.subscribe("42");
    await vi.waitFor(() => expect(f.cursors).toContain("0"));
    watches.subscribe("42", "wake");
    expect(f.servers).toHaveLength(1);
    const switchBranch = register === registerOmpEvents ? "session_switch" : "session_tree";
    await s.emit(switchBranch, {
      sessionManager: {
        getBranch: () => [],
        getLeafId: () => null,
        getSessionId: () => "elsewhere",
      },
    });
    expect(f.servers).toHaveLength(1);
    await s.emit(switchBranch, { isIdle: () => false });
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
    onTestFinished(async () => {
      await s.emit("session_shutdown");
    });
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
    expect(f.pages).toContainEqual(["first", "second"]);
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
    onTestFinished(async () => {
      await s.emit("session_shutdown");
    });
    await s.emit("session_start");
    watches.subscribe("42", "context");
    await vi.waitFor(() => expect(f.cursors).toContain("0"));
    await f.servers[0]?.close();
    f.comments.push("offline");
    await vi.waitFor(() => expect(JSON.stringify(s.branch)).toContain("#offline"), {
      timeout: 3000,
    });
    expect(s.sendMessage).not.toHaveBeenCalled();
    expect(f.servers).toHaveLength(2);
    await s.emit("session_shutdown");
    const saved = s.branch.splice(0);
    await s.emit("session_start");
    expect(await s.emit("before_agent_start")).toBeUndefined();
    s.branch.push(...saved);
    await s.emit("session_tree");
    expect(await s.emit("before_agent_start")).toContain("#offline");
    await s.emit("session_tree");
    expect(await s.emit("before_agent_start")).toBeUndefined();
  });

  it("drops only the cancelled watch's pending context, even after following it again", async ({
    onTestFinished,
  }) => {
    const s = session();
    const f = forum();
    const watches = register(s.host, f.options);
    onTestFinished(async () => {
      await s.emit("session_shutdown");
    });
    await s.emit("session_start");
    watches.subscribe("42", "context");
    watches.subscribe("43", "context");
    await vi.waitFor(() => {
      const entries = s.branch.map((entry) => entry.data);
      for (const id of ["42", "43"]) {
        expect(entries).toContainEqual(expect.objectContaining({ id, cursor: "0" }));
      }
    });
    f.comments.push("first", "second");
    await vi.waitFor(() => {
      expect(JSON.stringify(s.branch)).toContain("42#second");
      expect(JSON.stringify(s.branch)).toContain("43#second");
    });
    await watches.unsubscribe("42");
    watches.subscribe("42", "context");
    const prompt = await s.emit("before_agent_start");
    expect(prompt).not.toContain("42#");
    expect(prompt).toMatch(/43#first.*43#second/s);
    expect(await s.emit("before_agent_start")).toBeUndefined();
  });

  it("never restores a wake subscription for a one-shot run", async () => {
    const s = session();
    const f = forum();
    const watches = register(s.host, f.options);
    await s.emit("session_start");
    watches.subscribe("42", "wake");
    await vi.waitFor(() => expect(f.servers).toHaveLength(1));
    await s.emit("session_shutdown");
    await s.emit("session_start", { mode: "print", hasUI: false });
    expect(() => watches.subscribe("42")).toThrow(/interactive/);
    expect(f.servers).toHaveLength(1);
  });
});

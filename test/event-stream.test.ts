import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { EventsExtension } from "@modelcontextprotocol/server/ext/events";
import { expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { EventsUnavailableError, readEventStream } from "../src/events/stream.ts";
import { createMcpServer, type McpExtensionOptions } from "../src/mcp.ts";
import { serveStdio } from "../src/stdio.ts";
import { echo, serverInfo } from "./fixtures/demo.ts";

type StreamOptions = Parameters<typeof readEventStream>[0];

const name = "issue.comment";
const payloadSchema = z.object({ body: z.string() });

function open(extensions: McpExtensionOptions["extensions"]) {
  const [reader, writer] = InMemoryTransport.createLinkedPair();
  const server = serveStdio(() => createMcpServer(serverInfo, [echo], { extensions }), {
    transport: writer,
  });
  const events = new EventsClientExtension();
  const client = new Client(serverInfo, {
    extensions: [events],
    versionNegotiation: { mode: { pin: "2026-07-28" } },
  });
  const controller = new AbortController();
  return {
    controller,
    client,
    writer,
    options: {
      async connect() {
        await client.connect(reader);
        return { client, events };
      },
      name,
      arguments: { issue: 42 },
      signal: controller.signal,
      cursor: "before",
      onGap: vi.fn<StreamOptions["onGap"]>(),
      onReady: vi.fn<StreamOptions["onReady"]>(),
      onEvent: vi.fn<StreamOptions["onEvent"]>(),
    },
    async [Symbol.asyncDispose]() {
      controller.abort();
      await server.close();
    },
  };
}

it.for(["poll", "push"] as const)(
  "discovers %s, reports missing history and only advances after the full page",
  async (mode) => {
    const source = new EventsExtension();
    const reads: unknown[] = [];
    source.registerEvent(name, {
      delivery: mode === "poll" ? { push: false } : {},
      inputSchema: z.object({ issue: z.number() }),
      payloadSchema,
      check({ mode: selected }, ...[args, cursor]) {
        reads.push({ selected, args, cursor });
        return {
          events: [
            { eventId: "one", data: { body: "First" } },
            { eventId: "two", data: { body: "Second" } },
          ],
          cursor: "after",
          truncated: true,
        };
      },
    });
    await using stream = open([source]);
    const { options } = stream;
    options.onEvent.mockImplementation(({ id }) => {
      if (id === "two") stream.controller.abort();
    });
    await readEventStream(options);
    expect(reads[0]).toEqual({ selected: mode, args: { issue: 42 }, cursor: "before" });
    expect(options.onGap).toHaveBeenCalledExactlyOnceWith(mode === "poll" ? "after" : "before");
    expect(options.onReady).toHaveBeenCalledExactlyOnceWith("before");
    expect(options.onEvent.mock.calls).toEqual([
      [{ id: "one", data: { body: "First" } }, "before"],
      [{ id: "two", data: { body: "Second" } }, "after"],
    ]);
    expect(stream.client.transport).toBeUndefined();
  },
);

it.for(["abort", "disconnect"] as const)("ends an idle push stream on %s", async (end) => {
  const source = new EventsExtension();
  const released = Promise.withResolvers<void>();
  source.registerEvent(name, {
    payloadSchema,
    check: () => ({ events: [], cursor: "head" }),
    onUnsubscribe: () => released.resolve(),
  });
  await using stream = open([source]);
  const ready = Promise.withResolvers<void>();
  stream.options.onReady.mockImplementation(() => ready.resolve());
  const reading = readEventStream({ ...stream.options, cursor: null });
  await Promise.race([ready.promise, reading]);
  expect(stream.options.onReady).toHaveBeenCalledExactlyOnceWith("head");
  if (end === "abort") stream.controller.abort();
  else await stream.writer.close();
  await reading;
  await released.promise;
  expect(stream.options.onEvent).not.toHaveBeenCalled();
  expect(stream.client.transport).toBeUndefined();
});

it("cancels while the first poll is still pending", async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const source = new EventsExtension();
  source.registerEvent(name, {
    delivery: { push: false },
    payloadSchema,
    async check() {
      started.resolve();
      await finish.promise;
      return { events: [], cursor: "late" };
    },
  });
  await using stream = open([source]);
  const reading = readEventStream(stream.options);
  try {
    await Promise.race([started.promise, reading]);
    stream.controller.abort();
    await reading;
    expect(stream.options.onReady).not.toHaveBeenCalled();
    expect(stream.client.transport).toBeUndefined();
  } finally {
    finish.resolve();
  }
});

it("propagates delivery failure without processing prefetched events", async () => {
  const source = new EventsExtension();
  source.registerEvent(name, {
    payloadSchema,
    check: () => ({
      events: [
        { eventId: "one", data: { body: "First" } },
        { eventId: "two", data: { body: "Second" } },
      ],
      cursor: "after",
    }),
  });
  await using stream = open([source]);
  const failure = new Error("Cannot save the event");
  stream.options.onEvent.mockImplementation(() => {
    throw failure;
  });
  await expect(readEventStream(stream.options)).rejects.toBe(failure);
  expect(stream.options.onEvent).toHaveBeenCalledExactlyOnceWith(
    { id: "one", data: { body: "First" } },
    "before",
  );
  expect(stream.client.transport).toBeUndefined();
});

it.for(["extension", "name"] as const)(
  "closes the client when the %s is missing",
  async (missing) => {
    const source = new EventsExtension();
    source.registerEvent("issue.closed", { emitOnly: true, payloadSchema });
    await using stream = open(missing === "extension" ? [] : [source]);
    await expect(readEventStream(stream.options)).rejects.toBeInstanceOf(EventsUnavailableError);
    expect(stream.options.onReady).not.toHaveBeenCalled();
    expect(stream.client.transport).toBeUndefined();
  },
);

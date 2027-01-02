import { setImmediate } from "node:timers/promises";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { createEventExtensions, createEventRegistry, defineEvent } from "../src/events.ts";
import { Type } from "../src/index.ts";
import { composeMcpPackages } from "../src/mcp-packages.ts";
import { createMcpServer, type McpExtensionOptions } from "../src/mcp.ts";
import { echo, serverInfo } from "./fixtures/demo.ts";

const source = {
  name: "comment.added",
  description: "New comments on a thread.",
  history: "replayable",
  input: Type.Object({ thread: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
  payload: Type.Object({ body: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
} as const;
const view = { provider: "forum", target: "42", filters: "all", scope: "public" };
const subscription = { name: source.name, arguments: { thread: "42" }, cursor: "0" };
const response = z.looseObject({ cursor: z.string(), events: z.array(z.unknown()) });

async function open(extensions: McpExtensionOptions["extensions"], principal = "reader") {
  const handler = createMcpHandler(() => createMcpServer(serverInfo, [echo], { extensions }));
  const feed = new EventsClientExtension();
  const client = new Client(serverInfo, {
    extensions: [feed],
    versionNegotiation: { mode: { pin: "2026-07-28" } },
  });
  const close = async () => {
    await client.close();
    await handler.close();
  };
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://localhost/mcp"), {
        fetch: async (input, init) =>
          await handler.fetch(new Request(input, init), {
            authInfo: { clientId: principal, token: "unused", scopes: [] },
          }),
      }),
    );
  } catch (error) {
    await close();
    throw error;
  }
  return {
    feed,
    poll: (options: Readonly<Record<string, unknown>> = {}) =>
      client.request({ method: "events/poll", params: { ...subscription, ...options } }, response),
    [Symbol.asyncDispose]: close,
  };
}

it("names both owners and refuses repairs aimed at another package", () => {
  const event = defineEvent({ ...source, check: () => ({ events: [], cursor: "0" }) });
  const first = { name: "first", tools: [echo], events: [event] };
  expect(() => composeMcpPackages([first, { name: "second", tools: [echo] }])).toThrow(
    /demo_echo.*first.*second/,
  );
  expect(() => composeMcpPackages([first, { name: "second", events: [event] }])).toThrow(
    /comment\.added.*first.*second/,
  );
  expect(() =>
    composeMcpPackages([first, { name: "second", prepareArguments: { demo_echo: () => ({}) } }]),
  ).toThrow(/second.*demo_echo/);
});

it("shares a read across servers without sharing delivery or the resume position", async () => {
  const joined = Promise.withResolvers<void>();
  const upstream: string[] = [];
  let requests = 0;
  const event = defineEvent({
    ...source,
    share({ thread }) {
      if (++requests === 2) joined.resolve();
      return { ...view, target: String(Number(thread)) };
    },
    async check(_, { cursor }) {
      upstream.push(String(cursor));
      await joined.promise;
      const id = String(Number(cursor) + 1);
      return { events: [{ eventId: id, data: { body: `Comment ${id}` } }], cursor: id };
    },
  });
  const extensions = createEventExtensions([event], { checkIntervalMs: 60_000 });
  await using left = await open(extensions);
  await using right = await open(extensions);
  const [poll, push] = await Promise.all([
    left.poll({ arguments: { thread: "042" } }),
    right.feed.subscribe({ ...subscription, delivery: "push" }),
  ]);
  const iterator = push[Symbol.asyncIterator]();
  expect(poll).toMatchObject({ events: [{ eventId: "1" }], cursor: "1" });
  expect(await iterator.next()).toMatchObject({ value: { eventId: "1" } });
  expect(upstream).toEqual(["0"]);
  const saved = push.cursor;
  expect(saved).toBe("0");
  await push.cancel();
  expect(await left.poll({ cursor: poll.cursor })).toMatchObject({ events: [{ eventId: "2" }] });
  const resumed = await right.feed.subscribe({ ...subscription, cursor: saved, delivery: "push" });
  expect(await resumed[Symbol.asyncIterator]().next()).toMatchObject({ value: { eventId: "1" } });
  await resumed.cancel();
  expect(upstream).toEqual(["0", "1", "0"]);
});

it("aborts after the last stream leaves but keeps a late rate limit", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const paired = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  let requests = 0;
  const signals: AbortSignal[] = [];
  const event = defineEvent({
    ...source,
    share() {
      if (++requests === 4) paired.resolve();
      return view;
    },
    async check(_, { cursor, signal }) {
      if (cursor === "0") return { events: [], cursor: "1", hasMore: true };
      signals.push(signal);
      signal.addEventListener("abort", () => stopped.resolve(), { once: true });
      await stopped.promise;
      return { retryAfterMs: 60_000 };
    },
  });
  const extensions = createEventExtensions([event]);
  await using left = await open(extensions);
  await using right = await open(extensions);
  const request = { ...subscription, delivery: "push" } as const;
  const [a, b] = await Promise.all([left.feed.subscribe(request), right.feed.subscribe(request)]);
  await paired.promise;
  await a.cancel();
  expect(signals.map((s) => s.aborted)).toEqual([false]);
  await b.cancel();
  await stopped.promise;
  expect(signals.map((s) => s.aborted)).toEqual([true]);
  await setImmediate();
  vi.setSystemTime(Date.now() + 1000);
  await expect(left.poll()).rejects.toMatchObject({
    code: -32025,
    data: { retryAfterMs: 59_000 },
  });
});

it("offers webhooks only to signed-in readers when the host opts in", async () => {
  const event = defineEvent({ ...source, check: () => ({ events: [], cursor: "0" }) });
  const extensions = createEventExtensions([event], {
    getPrincipal: ({ http }) => http?.authInfo?.clientId || null,
    webhook: { ttlMs: 60_000, sender: () => Promise.resolve({ status: 200, body: "" }) },
  });
  await using member = await open(extensions, "alice");
  await using guest = await open(extensions, "");
  expect((await member.feed.list()).events).toMatchObject([
    { delivery: ["poll", "push", "webhook"] },
  ]);
  expect((await guest.feed.list()).events).toMatchObject([{ delivery: ["poll", "push"] }]);
});

it("shares scheduled checks with live polls but not with another principal", async () => {
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const readers: (string | null)[] = [];
  const event = defineEvent({
    ...source,
    share: () => view,
    async check(_, { principal }) {
      readers.push(principal);
      started.resolve();
      await resume.promise;
      if (principal !== "alice") return { forbidden: true };
      return { retryAfterMs: 60_000 };
    },
  });
  const registry = createEventRegistry([event], {
    getPrincipal: ({ http }) => http?.authInfo?.clientId ?? null,
  });
  const [watch] = registry.sources;
  expect(watch).toMatchObject({
    name: source.name,
    inputSchema: source.input,
    payloadSchema: source.payload,
    history: "replayable",
  });
  if (!watch) throw new Error("Missing registered source");
  const ctx = {
    principal: "alice",
    cursor: "0",
    maxEvents: 100,
    signal: AbortSignal.timeout(5000),
  };
  await expect(watch.check({}, ctx)).rejects.toThrow("Invalid event arguments");
  await using alice = await open(registry.extensions, "alice");
  const live = alice.poll();
  await started.promise;
  const scheduled = watch.check(subscription.arguments, ctx);
  const denied = watch.check(subscription.arguments, { ...ctx, principal: "bob" });
  resume.resolve();
  await expect(live).rejects.toMatchObject({ code: -32025 });
  expect(await scheduled).toEqual({ retryAfterMs: 60_000 });
  expect(await denied).toEqual({ forbidden: true });
  expect(await watch.check(subscription.arguments, { ...ctx, cursor: "1" })).toHaveProperty(
    "retryAfterMs",
  );
  expect(readers).toEqual(["alice", "bob"]);
});

it("requires an authenticated host and explicit egress for webhook delivery", () => {
  const webhook = { ttlMs: 60_000, sender: () => Promise.resolve({ status: 200, body: "" }) };
  expect(() => createEventExtensions([], { webhook })).toThrow("getPrincipal");
  expect(() =>
    createEventExtensions([], {
      getPrincipal: () => "alice",
      webhook: { ...webhook, sender: null as never },
    }),
  ).toThrow("public HTTPS sender");
});

it("keeps principals, visibility, pages and unknown scopes apart", async () => {
  const joined = Promise.withResolvers<void>();
  let requests = 0;
  let reads = 0;
  const event = defineEvent({
    ...source,
    share({ thread }) {
      if (++requests === 8) joined.resolve();
      return thread === "unknown" ? undefined : { ...view, scope: thread };
    },
    async check({ thread }, { principal, cursor, maxEvents, maxAgeMs }) {
      reads++;
      await joined.promise;
      const body = [thread, principal, cursor, maxEvents, maxAgeMs].join("/");
      const timestamp = new Date().toISOString();
      return { events: [{ eventId: "2", timestamp, data: { body } }], cursor: "2" };
    },
  });
  const extensions = createEventExtensions([event], {
    getPrincipal: ({ http }) => http?.authInfo?.clientId ?? null,
  });
  await using alice = await open(extensions, "alice");
  await using bob = await open(extensions, "bob");
  const unknown = { arguments: { thread: "unknown" } };
  const answers = await Promise.all([
    alice.poll(),
    bob.poll(),
    alice.poll({ arguments: { thread: "private" } }),
    alice.poll({ cursor: "1" }),
    alice.poll({ maxEvents: 1 }),
    alice.poll({ maxAgeMs: 60_000 }),
    alice.poll(unknown),
    alice.poll(unknown),
  ]);
  expect(reads).toBe(8);
  expect(answers.map(({ events }) => events[0])).toMatchObject(
    [
      "42/alice/0/100/",
      "42/bob/0/100/",
      "private/alice/0/100/",
      "42/alice/1/100/",
      "42/alice/0/1/",
      "42/alice/0/100/60000",
      "unknown/alice/0/100/",
      "unknown/alice/0/100/",
    ].map((body) => ({ data: { body } })),
  );
});

it("shares backoff across event types but not their pages or unrelated servers", async ({
  onTestFinished,
}) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const joined = Promise.withResolvers<void>();
  let requests = 0;
  function share() {
    if (++requests === 2) joined.resolve();
    return view;
  }
  const event = defineEvent({
    ...source,
    share,
    async check() {
      await joined.promise;
      return { retryAfterMs: 5000 };
    },
  });
  let reads = 0;
  const reply = defineEvent({
    ...source,
    name: "reply.added",
    share,
    async check() {
      reads++;
      await joined.promise;
      return { events: [], cursor: "2" };
    },
  });
  const extensions = createEventExtensions([event, reply]);
  await using left = await open(extensions);
  await using right = await open(extensions);
  await using other = await open(createEventExtensions([reply]));
  const name = reply.name;
  await Promise.all([
    expect(left.poll()).rejects.toMatchObject({ code: -32025, data: { retryAfterMs: 5000 } }),
    expect(right.poll({ name })).resolves.toMatchObject({ cursor: "2" }),
  ]);
  vi.setSystemTime(Date.now() + 2000);
  for (const options of [{ cursor: "1" }, { name }, { name, cursor: "1" }]) {
    await expect(right.poll(options)).rejects.toMatchObject({ data: { retryAfterMs: 3000 } });
  }
  expect(reads).toBe(1);
  expect(await other.poll({ name })).toMatchObject({ cursor: "2" });
  vi.setSystemTime(Date.now() + 3000);
  expect(await right.poll({ name })).toMatchObject({ cursor: "2" });
  expect(reads).toBe(3);
});

it("reports shared read capacity separately from a faulty share callback", async () => {
  const event = defineEvent({
    ...source,
    share({ thread }) {
      if (thread === "broken") throw new Error("private upstream details");
      return { ...view, scope: thread };
    },
    check: () => ({ retryAfterMs: 60_000 }),
  });
  await using client = await open(createEventExtensions([event], { maxSubscriptions: 2048 }));
  const poll = (thread: string) => client.poll({ arguments: { thread } });
  await expect(poll("broken")).rejects.toMatchObject({
    message: "Event source failed to identify a shared read",
  });
  for (let n = 0; n < 1024; n++) {
    await expect(poll(String(n))).rejects.toMatchObject({ data: { retryAfterMs: 60_000 } });
  }
  await expect(poll("next")).rejects.toMatchObject({
    code: -32025,
    data: { limit: "eventReads", max: 1024 },
  });
});

it("checks arguments before reading and reports access denial", async () => {
  let reads = 0;
  const event = defineEvent({
    ...source,
    history: "observed",
    check() {
      reads++;
      return { forbidden: true };
    },
  });
  await using client = await open(createEventExtensions([event]));
  expect((await client.feed.list()).events).toMatchObject([
    { _meta: { "dev.agntn/history": "observed" } },
  ]);
  await expect(client.poll({ arguments: { thread: 42 } })).rejects.toMatchObject({ code: -32602 });
  expect(reads).toBe(0);
  await expect(client.poll()).rejects.toMatchObject({ code: -32024 });
  expect(reads).toBe(1);
});

const item = { eventId: "1", data: { body: "One" } };
it.for([
  { problem: "missing ID", events: [item, { ...item, eventId: "" }] },
  { problem: "invalid payload", events: [item, { eventId: "2", data: { body: "" } }] },
  { problem: "invalid timestamp", events: [{ ...item, timestamp: "yesterday" }] },
  {
    problem: "invalid wire data",
    events: [{ ...item, data: { ...item.data, toJSON: () => ({}) } }],
  },
  {
    problem: "too many events",
    events: [item, { ...item, eventId: "2" }],
    maxEvents: 1,
    error: "Too many events",
  },
  {
    problem: "stalled pagination",
    events: [],
    cursor: "0",
    hasMore: true,
    error: "Event page didn't advance its cursor",
  },
  {
    problem: "failed upstream read",
    events: undefined,
    error: "Event source failed to return a complete page",
  },
])("rejects a page with $problem without losing the next good row", async (page) => {
  let failed = false;
  const event = defineEvent({
    ...source,
    share: () => view,
    check() {
      if (failed) return { events: [item], cursor: "1" };
      failed = true;
      if (!page.events) throw new Error("private upstream details");
      return { events: page.events, cursor: page.cursor ?? "2", hasMore: page.hasMore };
    },
  });
  await using client = await open(createEventExtensions([event]));
  await expect(client.poll({ maxEvents: page.maxEvents })).rejects.toThrow(
    page.error ?? "Invalid event page",
  );
  expect(await client.poll()).toMatchObject({ events: [item], cursor: "1" });
});

it("advertises nothing for an empty list and rejects ambiguous event names", async () => {
  await using client = await open(createEventExtensions([]));
  expect(client.feed.supported).toBe(false);
  const event = defineEvent({ ...source, check: () => ({ events: [], cursor: "0" }) });
  expect(() => createEventExtensions([event, event])).toThrow("Duplicate event: comment.added");
  for (const events of [[], [event]]) {
    expect(() => createEventExtensions(events, { maxSubscriptions: Number.NaN })).toThrow(
      /maxSubscriptions/u,
    );
  }
});

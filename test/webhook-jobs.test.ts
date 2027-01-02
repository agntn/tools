import { createHmac } from "node:crypto";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { setImmediate } from "node:timers/promises";

import { createD1 } from "@agntn/databases/d1/binding";
import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  WEBHOOK_SUBSCRIPTION_ID_HEADER,
  type WebhookSendRequest,
} from "@modelcontextprotocol/server/ext/events";
import { afterEach, assert, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { defineEvent } from "../src/events.ts";
import type { Database } from "../src/events/job-store.ts";
import { Type } from "../src/index.ts";
import { createMcpServer } from "../src/mcp.ts";
import { createWebhookJobs } from "../src/webhook-jobs.ts";
import { echo, serverInfo } from "./fixtures/demo.ts";

const original = Buffer.alloc(32, 1).toString("base64");
const rotated = Buffer.alloc(32, 2).toString("base64");
const url = "https://receiver.example.com/private-callback?token=private-token";
const target = { name: "issue.comment", arguments: { issue: 42 } };
const subscribed = z.object({
  result: z.object({ id: z.string().min(1), refreshBefore: z.iso.datetime() }),
});
const intervalMs = 1000;
const retryMs = 5000;
const leaseMs = 10_000;

function signature(post: Readonly<WebhookSendRequest>, key: string) {
  const { headers, body } = post;
  const signed = `${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`;
  return `v1,${createHmac("sha256", Buffer.from(key, "base64")).update(signed).digest("base64")}`;
}

function sqlite(connection: Pick<DatabaseSync, "prepare">) {
  const binding = {
    prepare(sql: string) {
      const statement = connection.prepare(sql);
      let params: readonly SQLInputValue[] = [];
      return {
        bind(...values: readonly SQLInputValue[]) {
          params = values;
          return this;
        },
        all<T>() {
          return Promise.resolve({ results: statement.all(...params) as T[] });
        },
        first<T>() {
          return Promise.resolve((statement.get(...params) as T | undefined) ?? null);
        },
        run() {
          const { changes } = statement.run(...params);
          return Promise.resolve({ meta: { changes: Number(changes) } });
        },
      };
    },
  };
  return createD1(binding);
}

async function open(profile: "sdk" | "openai" = "sdk") {
  vi.useFakeTimers({ toFake: ["Date"] });
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const directory = await mkdtempDisposable(join(tmpdir(), "tools-webhook-"));
  const file = join(directory.path, "jobs.db");
  const comments: string[] = [];
  const checks: (string | null)[] = [];
  const posts: WebhookSendRequest[] = [];
  const challenges: WebhookSendRequest[] = [];
  const statuses = new Map<string, number>();
  let pause: (() => Promise<void>) | undefined;
  const access = { forbidden: false, failing: "", abort: undefined as AbortController | undefined };
  const errors: string[] = [];
  const times = new Map<number, string>();
  const replay: { cursor?: string; maxAgeMs?: number } = {};
  const source = defineEvent({
    name: target.name,
    description: "New comments on an issue.",
    input: Type.Object({ issue: Type.Integer() }),
    payload: Type.Object({ text: Type.String() }),
    history: "replayable",
    async check({ issue }, { principal, cursor, maxEvents }) {
      checks.push(cursor);
      if (access.forbidden) return { forbidden: true };
      if (principal === access.failing) throw new Error("private provider details");
      access.abort?.abort();
      const start = cursor === null ? comments.length : Number(cursor);
      const page = comments.slice(start, start + maxEvents);
      const events = page.map((text, index) => ({
        eventId: `comment-${start + index + 1}`,
        timestamp: times.get(start + index),
        data: { text: `${principal}/${issue}/${text}` },
      }));
      const end = start + events.length;
      if (cursor !== null) await pause?.();
      return { cursor: String(end), events, hasMore: end < comments.length };
    },
  });
  function worker(database: Readonly<Database>) {
    return createWebhookJobs({
      database,
      key,
      events: [source],
      intervalMs,
      retryMs,
      leaseMs,
      getPrincipal: ({ http }) => http?.authInfo?.clientId ?? null,
      webhook: {
        profile,
        ttlMs: 60_000,
        onError: (error) => errors.push(error.message),
        sender(post) {
          const body = JSON.parse(post.body) as { type?: string; eventId: string };
          if (body.type === "verification") {
            challenges.push(post);
            return Promise.resolve({ status: 200, body: post.body });
          }
          posts.push(post);
          return Promise.resolve({
            status: statuses.get(body.type ?? body.eventId) ?? 200,
            body: "",
          });
        },
      },
    });
  }
  async function rpc(principal: string, key?: string) {
    using connection = new DatabaseSync(file);
    const jobs = worker(sqlite(connection));
    const handler = createMcpHandler(() =>
      createMcpServer(serverInfo, [echo], { extensions: jobs.extensions }),
    );
    const method = key ? "events/subscribe" : "events/unsubscribe";
    const version = "2026-07-28";
    const request = new Request("https://server.example.com/mcp", {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": version,
        "mcp-method": method,
        "mcp-name": target.name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...target,
          ...replay,
          delivery: { mode: "webhook", url, ...(key && { secret: `whsec_${key}` }) },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": version,
            "io.modelcontextprotocol/clientInfo": serverInfo,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    try {
      const response = await handler.fetch(request, {
        authInfo: { clientId: principal, token: "unused", scopes: [] },
      });
      const text = await response.text();
      const data = text.split("\n").find((line) => line.startsWith("data:"));
      return JSON.parse(data?.slice(5) ?? text) as unknown;
    } finally {
      await handler.close();
    }
  }
  async function processDue(limit = 1, signal = new AbortController().signal) {
    using connection = new DatabaseSync(file);
    return await worker(sqlite(connection)).processDue({ limit, signal });
  }
  async function duringCheck(action: () => Promise<void>) {
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    pause = () => {
      pause = undefined;
      started.resolve();
      return resume.promise;
    };
    const running = processDue();
    try {
      const result = await Promise.race([started.promise, running]);
      if (result !== undefined) assert.fail("Worker finished before checking the source");
      await action();
    } finally {
      resume.resolve();
      await running;
    }
  }
  return {
    comments,
    access,
    times,
    replay,
    subscribeResult: () => rpc("alice", original),
    errors,
    checks,
    posts,
    challenges,
    statuses,
    file,
    worker,
    processDue,
    duringCheck,
    bodies: () => posts.map(({ body }) => JSON.parse(body) as unknown),
    async subscribe(principal = "alice", secret = original) {
      return subscribed.parse(await rpc(principal, secret)).result;
    },
    cancel: () => rpc("alice"),
    [Symbol.asyncDispose]: () => directory.remove(),
  };
}

function advance(ms: number) {
  vi.setSystemTime(Date.now() + ms);
}

afterEach(() => {
  vi.useRealTimers();
});

it("starts Cron and a subscription together before the first delivery", async () => {
  await using host = await open();
  await Promise.all([host.processDue(), host.subscribe()]);
  host.comments.push("A");
  advance(intervalMs);
  expect(await host.processDue()).toBe(1);
  expect(host.bodies()).toMatchObject([{ eventId: "comment-1" }]);
});

it("lets Cron start while another request's migration is stalled", async () => {
  await using host = await open();
  using db = new DatabaseSync(host.file);
  const database = sqlite(db);
  const stalled = Promise.withResolvers<never>();
  vi.spyOn(database, "run").mockReturnValueOnce(stalled.promise);
  const jobs = host.worker(database);
  const first = jobs.migrate();
  try {
    const next = jobs.processDue({ limit: 1, signal: new AbortController().signal });
    expect(await Promise.race([next, setImmediate()])).toBe(0);
  } finally {
    stalled.reject(new Error("Request cancelled"));
    await expect(first).rejects.toThrow("Request cancelled");
  }
});

it("retries a failed migration on the same worker", async () => {
  await using host = await open();
  using db = new DatabaseSync(host.file);
  const jobs = host.worker(sqlite(db));
  const run = () => jobs.processDue({ limit: 1, signal: new AbortController().signal });
  db.exec("PRAGMA query_only = ON");
  await expect(run()).rejects.toThrow(/readonly/i);
  db.exec("PRAGMA query_only = OFF");
  expect(await run()).toBe(0);
  await jobs.migrate();
  await host.subscribe();
  expect(await run()).toBe(1);
});

it("keeps other packages' webhook tables and indexes intact in a shared database", async () => {
  await using host = await open();
  using db = new DatabaseSync(host.file);
  db.exec(`CREATE TABLE agntn_webhook_jobs (message TEXT);
    CREATE INDEX agntn_webhook_due ON agntn_webhook_jobs (message);
    INSERT INTO agntn_webhook_jobs VALUES ('another package')`);
  await host.subscribe();
  host.comments.push("A");
  expect(await host.processDue()).toBe(1);
  expect(host.bodies()).toMatchObject([{ eventId: "comment-1" }]);
  expect(db.prepare("SELECT message FROM agntn_webhook_jobs").all()).toEqual([
    { message: "another package" },
  ]);
  expect(
    db
      .prepare(
        "SELECT name, tbl_name FROM sqlite_schema WHERE type = 'index' AND name LIKE 'agntn%webhook_due' ORDER BY name",
      )
      .all(),
  ).toEqual([
    { name: "agntn_tools_webhook_due", tbl_name: "agntn_tools_webhook_jobs" },
    { name: "agntn_webhook_due", tbl_name: "agntn_webhook_jobs" },
  ]);
});

it("delivers only changes since the SDK handshake from a fresh SQLite connection", async () => {
  await using host = await open();
  host.comments.push("before");
  const { id } = await host.subscribe();
  expect(host.challenges).toMatchObject([{ url }]);
  expect(host.posts).toEqual([]);
  host.comments.push("after");
  expect(await host.processDue()).toBe(1);
  expect(host.checks).toEqual([null, "1"]);
  expect(host.bodies()).toMatchObject([
    { name: target.name, eventId: "comment-2", cursor: "2", data: { text: "alice/42/after" } },
  ]);
  const [post] = host.posts;
  assert(post);
  expect(post.url).toBe(url);
  expect(post.headers[WEBHOOK_SUBSCRIPTION_ID_HEADER]).toBe(id);
  expect(post.headers["webhook-signature"]).toBe(signature(post, original));
  expect(await host.processDue()).toBe(0);
  advance(intervalMs);
  expect(await host.processDue()).toBe(1);
  expect(host.checks.at(-1)).toBe("2");
  expect(host.posts).toHaveLength(1);
});

it("retries the unacknowledged suffix before advancing to new changes after restart", async () => {
  await using host = await open();
  await host.subscribe();
  host.comments.push("A", "B", "C");
  host.statuses.set("comment-2", 503);
  await host.processDue();
  expect(host.bodies()).toMatchObject([
    { eventId: "comment-1", cursor: "0" },
    { eventId: "comment-2", cursor: "0" },
  ]);
  const failed = host.posts[1];
  assert(failed);
  host.comments.splice(1, 2, "edited B", "edited C", "D");
  host.statuses.clear();
  advance(retryMs - 1);
  expect(await host.processDue()).toBe(0);
  advance(1);
  expect(await host.processDue()).toBe(1);
  expect(host.checks).toEqual([null, "0"]);
  const retry = host.posts[2];
  assert(retry);
  expect(retry.body).toBe(failed.body);
  expect(retry.headers["webhook-id"]).toBe(failed.headers["webhook-id"]);
  expect(retry.headers["webhook-signature"]).toBe(signature(retry, original));
  advance(intervalMs);
  await host.processDue();
  expect(host.checks.at(-1)).toBe("3");
  expect(host.bodies().slice(3)).toMatchObject([
    { eventId: "comment-3", cursor: "3", data: { text: "alice/42/C" } },
    { eventId: "comment-4", cursor: "4", data: { text: "alice/42/D" } },
  ]);
});

it("keeps callback details and both signing keys out of a database with a pending retry", async () => {
  await using host = await open();
  const { id } = await host.subscribe();
  expect((await host.subscribe("alice", rotated)).id).toBe(id);
  host.comments.push("A");
  host.statuses.set("comment-1", 503);
  await host.processDue();
  const [post] = host.posts;
  assert(post);
  expect(post.headers["webhook-signature"]).toBe(
    `${signature(post, rotated)} ${signature(post, original)}`,
  );
  const bytes = await readFile(host.file);
  expect(bytes.includes(id)).toBe(true);
  for (const value of [
    "receiver.example.com",
    "private-callback",
    "private-token",
    original,
    rotated,
  ]) {
    expect(bytes.includes(value)).toBe(false);
  }
});

it("excludes a second worker while a claim is held", async () => {
  await using host = await open();
  await host.subscribe();
  host.comments.push("A");
  await host.duringCheck(async () => {
    expect(await host.processDue()).toBe(0);
  });
  expect(host.checks).toEqual([null, "0"]);
  expect(host.bodies()).toMatchObject([{ eventId: "comment-1" }]);
});

it("rejects stale work when another worker takes over an expired lease", async () => {
  await using host = await open();
  await host.subscribe();
  host.comments.push("A");
  await host.duringCheck(async () => {
    advance(leaseMs + 1);
    host.comments.push("B");
    expect(await host.processDue()).toBe(1);
  });
  advance(intervalMs);
  await host.processDue();
  expect(host.checks.at(-1)).toBe("2");
  expect(host.bodies()).toMatchObject([{ eventId: "comment-1" }, { eventId: "comment-2" }]);
});

it("discards a checked page when its subscription was cancelled during the read", async () => {
  await using host = await open();
  await host.subscribe();
  host.comments.push("A");
  await host.duringCheck(async () => {
    expect(await host.cancel()).toMatchObject({ result: {} });
  });
  advance(leaseMs + 1);
  expect(await host.processDue()).toBe(0);
  expect(host.posts).toEqual([]);
});

it("resumes from the prior cursor under the renewed grant, not the stale claim", async () => {
  await using host = await open();
  const { id } = await host.subscribe();
  host.comments.push("A");
  await host.duringCheck(async () => {
    expect((await host.subscribe("alice", rotated)).id).toBe(id);
  });
  expect(host.posts).toEqual([]);
  expect(await host.processDue()).toBe(1);
  expect(host.bodies()).toMatchObject([{ eventId: "comment-1" }]);
  const [post] = host.posts;
  assert(post);
  expect(post.headers["webhook-signature"]).toBe(
    `${signature(post, rotated)} ${signature(post, original)}`,
  );
});

it("does not retry after grant expiry", async () => {
  await using host = await open();
  const { refreshBefore } = await host.subscribe();
  host.comments.push("A");
  host.statuses.set("comment-1", 503);
  await host.processDue();
  host.statuses.clear();
  vi.setSystemTime(Date.parse(refreshBefore));
  await host.processDue();
  expect(host.checks).toEqual([null, "0"]);
  expect(host.bodies()).toMatchObject([{ eventId: "comment-1" }]);
});

it.for([410, 413])("consumes only the refused event on HTTP %i", async (status) => {
  await using host = await open();
  await host.subscribe();
  host.comments.push("A", "B");
  host.statuses.set("comment-1", status);
  await host.processDue();
  host.comments.push("C");
  advance(retryMs);
  await host.processDue();
  expect(host.checks).toEqual([null, "0", "2"]);
  expect(host.bodies()).toMatchObject([
    { eventId: "comment-1" },
    { eventId: "comment-2" },
    { eventId: "comment-3" },
  ]);
});

it("retries the signed SDK termination after restart without checking the source again", async () => {
  await using host = await open();
  await host.subscribe();
  host.access.forbidden = true;
  host.statuses.set("terminated", 503);
  await host.processDue();
  expect(host.bodies()).toMatchObject([{ type: "terminated", error: { code: -32024 } }]);
  host.statuses.clear();
  advance(retryMs);
  await host.processDue();
  const [first, retry] = host.posts;
  assert(first && retry);
  expect(retry.body).toBe(first.body);
  expect(retry.headers["webhook-id"]).toBe(first.headers["webhook-id"]);
  expect(retry.headers["webhook-signature"]).toBe(signature(retry, original));
  advance(intervalMs);
  expect(await host.processDue()).toBe(0);
  expect(host.checks).toEqual([null, "0"]);
});

it("ends a forbidden OpenAI subscription without sending a control", async () => {
  await using host = await open("openai");
  await host.subscribe();
  host.access.forbidden = true;
  await host.processDue();
  advance(retryMs);
  expect(await host.processDue()).toBe(0);
  expect(host.posts).toEqual([]);
});

it("skips a body over 256 KiB without stranding later deliveries behind it", async () => {
  await using host = await open();
  await host.subscribe();
  host.comments.push("é".repeat(131_072), "B");
  host.statuses.set("comment-2", 503);
  await host.processDue();
  host.statuses.clear();
  advance(retryMs);
  await host.processDue();
  advance(intervalMs);
  await host.processDue();
  expect(host.checks).toEqual([null, "0", "2"]);
  expect(host.bodies()).toMatchObject([{ eventId: "comment-2" }, { eventId: "comment-2" }]);
});

it("reads at most one page per subscription even with spare capacity", async () => {
  await using host = await open();
  await host.subscribe();
  host.comments.push("A", "B", "C", "D");
  expect(await host.processDue(2)).toBe(1);
  expect(host.checks).toEqual([null, "0"]);
  expect(host.posts).toHaveLength(3);
  advance(intervalMs);
  expect(await host.processDue(2)).toBe(1);
  expect(host.checks.at(-1)).toBe("3");
  expect(host.bodies().slice(3)).toMatchObject([{ eventId: "comment-4", cursor: "4" }]);
});

it("backs off a failing source without blocking another subscriber in the same run", async () => {
  await using host = await open();
  await host.subscribe();
  advance(1);
  await host.subscribe("bob");
  host.comments.push("A");
  host.access.failing = "alice";
  expect(await host.processDue(2)).toBe(2);
  expect(host.errors).toEqual(["Webhook job failed"]);
  expect(host.bodies()).toMatchObject([{ data: { text: "bob/42/A" } }]);
  host.access.failing = "";
  advance(retryMs - 1);
  expect(await host.processDue(2)).toBe(1);
  expect(host.posts).toHaveLength(1);
  advance(1);
  expect(await host.processDue(2)).toBe(1);
  expect(host.bodies().at(-1)).toMatchObject({ data: { text: "alice/42/A" } });
});

it("propagates cancellation instead of reporting a failed job and continuing", async () => {
  await using host = await open();
  await host.subscribe();
  await host.subscribe("bob");
  const controller = new AbortController();
  host.access.abort = controller;
  await expect(host.processDue(2, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  expect(host.checks).toEqual([null, null, "0"]);
  expect(host.errors).toEqual([]);
});

it("removes an expired job even if its checkpoint cannot be decrypted", async () => {
  await using host = await open();
  const { refreshBefore } = await host.subscribe();
  using db = new DatabaseSync(host.file);
  db.exec("UPDATE agntn_tools_webhook_jobs SET checkpoint = 'unreadable'");
  vi.setSystemTime(Date.parse(refreshBefore));
  await host.subscribe("bob");
  host.comments.push("next");
  expect(await host.processDue()).toBe(1);
  expect(await host.processDue()).toBe(1);
  expect(host.bodies()).toMatchObject([{ data: { text: "bob/42/next" } }]);
  expect(host.errors).toEqual([]);
});

it("drops a pending termination when access is restored and the grant renewed", async () => {
  await using host = await open();
  await host.subscribe();
  host.access.forbidden = true;
  host.statuses.set("terminated", 503);
  await host.processDue();
  host.access.forbidden = false;
  await host.subscribe("alice", rotated);
  host.statuses.clear();
  host.comments.push("back");
  advance(retryMs);
  await host.processDue();
  expect(host.bodies()).toMatchObject([{ type: "terminated" }, { eventId: "comment-1" }]);
});

it.for(["sdk", "openai"] as const)(
  "keeps the original age cutoff across %s replay pages",
  async (profile) => {
    await using host = await open(profile);
    host.replay.cursor = "0";
    host.replay.maxAgeMs = 1000;
    host.comments.push("old", "new", "new", "old", "new");
    const now = Date.now();
    for (const index of [0, 3]) host.times.set(index, new Date(now - 60_000).toISOString());
    host.times.set(4, new Date(now - 500).toISOString());
    expect(await host.subscribeResult()).toMatchObject({ result: { truncated: true } });
    await host.processDue();
    advance(5000);
    await host.processDue();
    const ids = host.posts.map(({ body }) => {
      const event = JSON.parse(body) as { type?: string; eventId?: string };
      return event.type ?? event.eventId;
    });
    const gap = profile === "sdk" ? ["gap"] : [];
    expect(ids).toEqual(["comment-2", "comment-3", ...gap, "comment-5", ...gap]);
  },
);

it.for([true, false])("fits escaped bodies into D1 on opening replay: %s", async (opening) => {
  await using host = await open();
  if (opening) host.replay.cursor = "0";
  else await host.subscribe();
  const text = "\\".repeat(130_000);
  host.comments.push(text, text, text, text, text);
  host.statuses.set("comment-1", 503);
  if (opening) await host.subscribe();
  await host.processDue();
  using db = new DatabaseSync(host.file);
  const row = db
    .prepare(
      "SELECT length(subscription) + length(checkpoint) AS bytes FROM agntn_tools_webhook_jobs",
    )
    .get();
  expect(Number(row?.bytes)).toBeLessThan(2_000_000);
  host.statuses.clear();
  advance(retryMs);
  await host.processDue();
  await host.processDue();
  expect(host.posts).toHaveLength(6);
  expect(host.posts[1]?.body).toBe(host.posts[0]?.body);
  expect(host.errors).toEqual([]);
});

it("bounds claims without losing another principal's due subscription", async () => {
  await using host = await open();
  await host.subscribe();
  await host.subscribe("bob");
  host.comments.push("A");
  await expect(host.processDue(0)).rejects.toThrow();
  expect(await host.processDue(1)).toBe(1);
  expect(host.posts).toHaveLength(1);
  expect(await host.processDue(1)).toBe(1);
  expect(await host.processDue(1)).toBe(0);
  expect(host.posts).toHaveLength(2);
  expect(host.bodies()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ data: { text: "alice/42/A" } }),
      expect.objectContaining({ data: { text: "bob/42/A" } }),
    ]),
  );
});

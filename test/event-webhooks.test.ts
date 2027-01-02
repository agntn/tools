import { createHmac } from "node:crypto";

import { createMcpHandler } from "@modelcontextprotocol/server";
import {
  EVENTS_EXTENSION_ID,
  InMemoryWebhookSubscriptionStore,
  WEBHOOK_SUBSCRIPTION_ID_HEADER,
  type WebhookRedelivery,
  type WebhookSendRequest,
} from "@modelcontextprotocol/server/ext/events";
import { afterEach, assert, describe, expect, it, vi } from "vite-plus/test";
import { z } from "zod";

import { createEventRegistry, defineEvent } from "../src/events.ts";
import { Type } from "../src/index.ts";
import { createMcpServer } from "../src/mcp.ts";
import { echo, serverInfo } from "./fixtures/demo.ts";

const target = { name: "issue.comment", arguments: { issue: 42 } };
const delivery = { mode: "webhook", url: "https://receiver.example.com/comments" };
const original = Buffer.alloc(32, 1).toString("base64");
const rotated = Buffer.alloc(32, 2).toString("base64");
const subscribed = z.object({
  result: z.object({ id: z.string().min(1), refreshBefore: z.iso.datetime() }),
});

function signature(post: Readonly<WebhookSendRequest>, key: string) {
  const { headers, body } = post;
  const signed = `${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${body}`;
  return `v1,${createHmac("sha256", Buffer.from(key, "base64")).update(signed).digest("base64")}`;
}

function open(profile: "sdk" | "openai", version = "2026-07-28") {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const posts: WebhookSendRequest[] = [];
  const store = new InMemoryWebhookSubscriptionStore();
  const errors: string[] = [];
  const state = { revision: 0, gap: false, forbidden: false, echoChallenge: true, fail: false };
  const event = defineEvent({
    name: target.name,
    description: "New comments on an issue.",
    history: "replayable",
    input: Type.Object({ issue: Type.Integer({ "x-mcp-header": "Issue" }) }),
    payload: Type.Object({ body: Type.String() }),
    check({ issue }, { principal, cursor }) {
      if (state.forbidden) return { forbidden: true };
      const next = String(state.revision);
      const events =
        cursor === null || cursor === next || state.gap
          ? []
          : [{ eventId: `comment-${next}`, data: { body: `${principal}/${issue}/${next}` } }];
      return { cursor: next, events, truncated: state.gap };
    },
  });
  const queue: WebhookRedelivery[] = [];
  const registryForJob = () =>
    createEventRegistry([event], {
      getPrincipal: ({ http }) => http?.authInfo?.clientId ?? null,
      checkIntervalMs: 100,
      webhook: {
        profile,
        store,
        ttlMs: 60_000,
        retryQueue(message) {
          queue.push(message);
          return Promise.resolve();
        },
        onError(error) {
          errors.push(error.message);
        },
        sender(request) {
          posts.push(request);
          if (state.fail) throw new Error("private egress detail");
          const body = state.echoChallenge ? request.body : '{"challenge":"wrong"}';
          return Promise.resolve({ status: 200, body });
        },
      },
    });
  const registry = registryForJob();
  const handler = createMcpHandler(() =>
    createMcpServer(serverInfo, [echo], { extensions: registry.extensions }),
  );
  const legacy = version === "2025-11-25";
  const envelope = legacy
    ? {}
    : {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": version,
          "io.modelcontextprotocol/clientInfo": serverInfo,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      };
  function client(principal: string | null) {
    async function rpc(
      method: string,
      params: Readonly<Record<string, unknown>> = {},
      issue = "42",
    ) {
      const request = new Request("https://server.example.com/mcp", {
        method: "POST",
        headers: {
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": version,
          "mcp-method": method,
          ...(typeof params.name === "string" && {
            "mcp-name": params.name,
            "mcp-param-issue": issue,
          }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, ...envelope } }),
      });
      const response = await handler.fetch(
        request,
        principal === null
          ? {}
          : {
              authInfo: { clientId: principal, token: "unused", scopes: [] },
            },
      );
      const text = await response.text();
      const data = text.split("\n").find((line) => line.startsWith("data:"));
      return JSON.parse(data?.slice(5) ?? text) as unknown;
    }
    return {
      rpc,
      discover: () =>
        legacy
          ? rpc("initialize", {
              protocolVersion: version,
              capabilities: {},
              clientInfo: serverInfo,
            })
          : rpc("server/discover"),
      subscribe: (key = original, url = delivery.url) =>
        rpc("events/subscribe", {
          ...target,
          delivery: { ...delivery, url, secret: `whsec_${key}` },
        }),
      cancel: () => rpc("events/unsubscribe", { ...target, delivery }),
    };
  }
  return {
    client,
    registryForJob,
    queue,
    errors,
    state,
    posts,
    store,
    async tick() {
      state.revision++;
      await vi.advanceTimersByTimeAsync(100);
      await registry.settled();
    },
    [Symbol.asyncDispose]: () => handler.close(),
  };
}

afterEach(() => {
  vi.useRealTimers();
});

it.for(["2025-11-25", "2026-07-28"])(
  "advertises only webhooks to OpenAI on %s",
  async (version) => {
    await using server = open("openai", version);
    const alice = server.client("alice");
    expect(await alice.discover()).toMatchObject({ result: { capabilities: { events: {} } } });
    expect(await alice.rpc("events/list")).toMatchObject({
      result: { events: [{ name: target.name, delivery: ["webhook"] }] },
    });
    for (const method of ["events/poll", "events/stream"]) {
      expect(await alice.rpc(method, target)).toMatchObject({ error: { code: -32601 } });
    }
    expect(await alice.subscribe()).toMatchObject({ result: { cursor: "0" } });
    expect(await alice.cancel()).toMatchObject({ result: {} });
    expect(await alice.cancel()).toMatchObject({ result: {} });
  },
);

it("retains the SDK discovery contract and all three delivery modes", async () => {
  await using server = open("sdk");
  const alice = server.client("alice");
  expect(await alice.discover()).toMatchObject({
    result: { capabilities: { extensions: { [EVENTS_EXTENSION_ID]: {} } } },
  });
  expect(await alice.rpc("events/list")).toMatchObject({
    result: { events: [{ name: target.name, delivery: ["poll", "push", "webhook"] }] },
  });
  expect(await alice.rpc("events/poll", target)).toMatchObject({ result: { cursor: "0" } });
});

describe.each(["sdk", "openai"] as const)("%s webhooks", (profile) => {
  it("reports a scheduled gap before advancing the SDK checkpoint", async () => {
    await using server = open(profile);
    const { id } = subscribed.parse(await server.client("alice").subscribe()).result;
    server.posts.length = 0;
    server.state.gap = true;
    server.state.revision++;
    const job = {
      subscriptionId: id,
      cursor: "0",
      maxEvents: 1,
      signal: new AbortController().signal,
    };
    const worker = server.registryForJob();
    if (profile === "sdk") {
      server.state.fail = true;
      await expect(worker.dispatch(job)).rejects.toThrow("gap delivery failed");
      expect(server.queue).toEqual([]);
      server.state.fail = false;
      server.posts.length = 0;
    }
    expect(await worker.dispatch(job)).toMatchObject({ cursor: "1", truncated: true });
    if (profile === "openai") expect(server.posts).toEqual([]);
    else {
      const [post] = server.posts;
      assert(post);
      expect(JSON.parse(post.body)).toEqual({ type: "gap", cursor: "1" });
      expect(post.headers["webhook-signature"]).toBe(signature(post, original));
    }
  });

  it("checks the issue header before verifying a callback", async () => {
    await using server = open(profile);
    const response = await server.client("alice").rpc(
      "events/subscribe",
      {
        ...target,
        delivery: { ...delivery, secret: `whsec_${original}` },
      },
      "43",
    );
    expect(response).toMatchObject({ error: { code: -32020 } });
    expect(server.posts).toEqual([]);
  });

  it("dispatches from a cold worker and retries against the current grant", async () => {
    await using server = open(profile);
    const alice = server.client("alice");
    const { id } = subscribed.parse(await alice.subscribe()).result;
    const job = {
      subscriptionId: id,
      cursor: "0",
      maxEvents: 1,
      signal: new AbortController().signal,
    };
    server.state.revision++;
    server.state.fail = true;
    expect(await server.registryForJob().dispatch(job)).toMatchObject({ cursor: "1" });
    const [message] = server.queue;
    assert(message);
    expect(message).toMatchObject({ subscriptionId: id, attempts: 1, delayMs: 5000 });
    expect(JSON.parse(message.body)).toMatchObject({ cursor: "1", data: { body: "alice/42/1" } });
    expect(JSON.stringify(message)).not.toContain(original);
    server.state.fail = false;
    await alice.subscribe(rotated);
    await server.registryForJob().redeliver(message);
    const post = server.posts.at(-1);
    assert(post);
    expect(post.body).toBe(message.body);
    expect(post.headers["webhook-id"]).toBe(message.webhookId);
    expect(post.headers["webhook-signature"]).toBe(
      `${signature(post, rotated)} ${signature(post, original)}`,
    );
    server.posts.length = 0;
    server.state.forbidden = true;
    expect(await server.registryForJob().dispatch(job)).toEqual({ forbidden: true });
    await alice.cancel();
    await server.registryForJob().redeliver(message);
    expect(await server.registryForJob().dispatch(job)).toBeUndefined();
    expect(server.posts).toEqual([]);
  });
  it("rejects anonymous subscriptions before egress and refuses a wrong challenge", async () => {
    await using server = open(profile);
    expect(await server.client(null).subscribe()).toMatchObject({ error: { code: -32024 } });
    expect(server.posts).toEqual([]);
    server.state.echoChallenge = false;
    expect(await server.client("alice").subscribe()).toMatchObject({
      error: { code: profile === "sdk" ? -32027 : -32015, data: { reason: "challenge_failed" } },
    });
    expect(await server.client("alice").subscribe()).toMatchObject({
      error: { data: { reason: "challenge_failed" } },
    });
    await server.tick();
    expect(server.posts).toHaveLength(1);
    const [post] = server.posts;
    assert(post);
    expect(post).toMatchObject({ url: delivery.url, trusted: false });
    expect(
      z
        .object({ type: z.literal("verification"), challenge: z.string().min(1) })
        .parse(JSON.parse(post.body)).challenge,
    ).not.toBe("wrong");
    expect(post.headers["webhook-signature"]).toBe(signature(post, original));
  });

  it("refuses HTTP callbacks before egress", async () => {
    await using server = open(profile);
    const alice = server.client("alice");
    expect(await alice.subscribe(original, "http://receiver.example.com/comments")).toMatchObject({
      error: { code: -32602 },
    });
    expect(server.posts).toEqual([]);
  });

  it("does not echo a rejected grant in an RPC error", async () => {
    await using server = open(profile);
    vi.spyOn(server.store, "put").mockRejectedValue(new Error(`private: whsec_${original}`));
    const reply = await server.client("alice").subscribe();
    expect(reply).toHaveProperty("error");
    expect(JSON.stringify([reply, server.errors])).not.toContain(original);
  });

  it("keeps sender exceptions out of RPC errors and diagnostics", async () => {
    await using server = open(profile);
    server.state.fail = true;
    const response = await server.client("alice").subscribe();
    expect(server.posts).toHaveLength(1);
    expect(response).toMatchObject({
      error: { code: profile === "sdk" ? -32027 : -32015, data: { reason: "connection_refused" } },
    });
    expect(JSON.stringify([response, server.errors])).not.toContain("private egress detail");
  });

  it("renews in place and signs the next event with the rotated secret", async () => {
    await using server = open(profile);
    const alice = server.client("alice");
    const first = subscribed.parse(await alice.subscribe()).result;
    expect(Date.parse(first.refreshBefore)).toBe(Date.now() + 60_000);
    await server.tick();
    expect(server.posts).toHaveLength(2);
    const initial = server.posts[1];
    assert(initial);
    expect(initial.headers["webhook-signature"]).toBe(signature(initial, original));
    const renewal = subscribed.parse(await alice.subscribe(rotated)).result;
    expect(renewal.id).toBe(first.id);
    expect(Date.parse(renewal.refreshBefore)).toBe(Date.now() + 60_000);
    await server.tick();
    const post = server.posts.at(-1);
    assert(post);
    expect(post.headers[WEBHOOK_SUBSCRIPTION_ID_HEADER]).toBe(first.id);
    expect(post.headers["webhook-timestamp"]).toBe(String(Math.floor(Date.now() / 1000)));
    expect(JSON.parse(post.body)).toMatchObject({
      name: target.name,
      eventId: "comment-2",
      data: { body: "alice/42/2" },
    });
    if (profile === "openai") expect(post.headers["webhook-id"]).toBe("comment-2");
    expect(post.headers["webhook-signature"]).toBe(
      `${signature(post, rotated)} ${signature(post, original)}`,
    );
    expect(await alice.cancel()).toMatchObject({ result: {} });
  });

  it("isolates cancellation by principal and stops delivering at expiry", async () => {
    await using server = open(profile);
    const alice = server.client("alice");
    const bob = server.client("bob");
    const a = subscribed.parse(await alice.subscribe()).result;
    const b = subscribed.parse(await bob.subscribe()).result;
    expect(a.id).not.toBe(b.id);
    expect(await alice.cancel()).toMatchObject({ result: {} });
    server.posts.length = 0;
    await server.tick();
    expect(server.posts.map(({ body }) => JSON.parse(body) as unknown)).toMatchObject([
      { data: { body: "bob/42/1" } },
    ]);
    vi.setSystemTime(Date.parse(b.refreshBefore) - 100);
    await server.tick();
    expect(await server.store.get(b.id)).toBeUndefined();
    expect(server.posts).toHaveLength(1);
  });

  it("sends gap and termination controls only in the SDK profile", async () => {
    await using server = open(profile);
    const { id } = subscribed.parse(await server.client("alice").subscribe()).result;
    server.posts.length = 0;
    server.state.gap = true;
    await server.tick();
    expect(await server.store.get(id)).toMatchObject({ id });
    server.state.forbidden = true;
    await server.tick();
    expect(await server.store.get(id)).toBeUndefined();
    expect(server.posts.map(({ body }) => JSON.parse(body) as unknown)).toMatchObject(
      profile === "sdk" ? [{ type: "gap" }, { type: "terminated" }] : [],
    );
  });
});

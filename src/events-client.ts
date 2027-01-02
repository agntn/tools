import { setTimeout as delay } from "node:timers/promises";

import { Client, type Transport } from "@modelcontextprotocol/client";

import {
  deliverEvent,
  isInteractive,
  type EventContext,
  type EventHost,
  type OmpEventHost,
} from "./events/host.ts";
import { eventsSdk, EventsUnavailableError, readEventStream } from "./events/stream.ts";

export type EventMode = "notify" | "context" | "wake";

export interface EventClientOptions {
  /** Keep this stable across restarts and distinct from other extensions. */
  readonly namespace: string;
  /** The watch owns this connection and closes it on unsubscribe. */
  readonly transport: (id: string, signal: AbortSignal) => Transport | Promise<Transport>;
  /** Rebuild the request from a public ID. Neither arguments nor transport options belong in the session. */
  readonly resolve: (
    id: string,
  ) => { readonly name: string; readonly arguments?: Record<string, unknown> } | undefined;
}

export interface EventWatches {
  /** Call from an interactive command. Only an explicit "wake" starts a turn. */
  readonly subscribe: (id: string, mode?: EventMode) => void;
  readonly unsubscribe: (id: string) => Promise<void>;
}

interface Checkpoint {
  readonly id: string;
  readonly mode: EventMode;
  readonly cursor: string | null;
  readonly eventId?: string;
  readonly context?: string;
}

function isMode(value: unknown): value is EventMode {
  return value === "notify" || value === "context" || value === "wake";
}

function isCheckpoint(value: object): value is Checkpoint {
  return (
    "id" in value &&
    typeof value.id === "string" &&
    "mode" in value &&
    isMode(value.mode) &&
    "cursor" in value &&
    (typeof value.cursor === "string" || value.cursor === null) &&
    (!("eventId" in value) || typeof value.eventId === "string")
  );
}

function parseEntry(data: unknown) {
  if (typeof data === "string") return data;
  if (data && typeof data === "object" && isCheckpoint(data)) return data;
  return undefined;
}

function restore(ctx: EventContext, key: string) {
  const saved = new Map<string, { checkpoint: Checkpoint; seen: Set<string> }>();
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type !== "custom" || entry.customType !== key) continue;
    const data = parseEntry(entry.data);
    if (typeof data === "string") saved.delete(data);
    else if (data) {
      const seen = saved.get(data.id)?.seen ?? new Set<string>();
      if (data.eventId !== undefined) seen.add(data.eventId);
      saved.set(data.id, { checkpoint: data, seen });
    }
  }
  return saved;
}

function* unreadEntries(ctx: EventContext, key: string) {
  const branch = ctx.sessionManager.getBranch();
  const receipt = branch.findLast(
    (entry) => entry.type === "custom_message" && entry.customType === key,
  );
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (!entry || entry.id === receipt?.details) break;
    if (entry.type === "custom" && entry.customType === key) yield entry;
  }
}

function pendingContext(ctx: EventContext, key: string) {
  const pending: string[] = [];
  const cancelled = new Set<string>();
  let last: string | undefined;
  for (const entry of unreadEntries(ctx, key)) {
    const data = parseEntry(entry.data);
    if (typeof data === "string") cancelled.add(data);
    else if (data && typeof data.context === "string" && !cancelled.has(data.id)) {
      pending.push(data.context);
      last ??= entry.id;
    }
  }
  if (!last) return undefined;
  return {
    message: {
      customType: key,
      content: pending.reverse().join("\n"),
      display: false as const,
      details: last,
    },
  };
}

async function acquire(
  factory: EventClientOptions["transport"],
  request: { readonly id: string; readonly signal: AbortSignal },
) {
  const { signal, id } = request;
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(signal.reason);
  signal.addEventListener("abort", stop, { once: true });
  try {
    const pending = Promise.resolve(factory(id, signal));
    try {
      return await Promise.race([pending, stopped.promise]);
    } catch (error) {
      if (signal.aborted)
        void pending.then((connection) => connection.close()).catch(() => undefined);
      throw error;
    }
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

async function open(
  transport: EventClientOptions["transport"],
  request: { readonly id: string; readonly signal: AbortSignal },
) {
  const { EventsClientExtension } = await eventsSdk();
  request.signal.throwIfAborted();
  const events = new EventsClientExtension();
  const client = new Client(
    { name: "agntn-tools", version: "1" },
    {
      extensions: [events],
      versionNegotiation: { mode: { pin: "2026-07-28" } },
    },
  );
  try {
    const connection = await acquire(transport, request);
    if (request.signal.aborted) {
      await connection.close();
      request.signal.throwIfAborted();
    }
    await client.connect(connection, { signal: request.signal });
    return { client, events };
  } catch (error) {
    await client.close();
    throw error;
  }
}

interface Listener {
  readonly ctx: EventContext;
  readonly signal: AbortSignal;
  readonly read: (ready: () => void) => Promise<void>;
}

async function listen({ ctx, signal, read }: Listener) {
  let attempt = 0;
  const ready = () => {
    attempt = 0;
  };
  while (!signal.aborted) {
    let reason = "MCP event stream closed.";
    try {
      await read(ready);
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof EventsUnavailableError) {
        ctx.ui.notify(error.message, "warning");
        return;
      }
      reason = "Could not open or read the MCP event stream.";
    }
    if (signal.aborted) return;
    if (attempt === 0) ctx.ui.notify(`${reason} Reconnecting...`, "warning");
    if (attempt === 5)
      ctx.ui.notify(
        "MCP events still unavailable. Check the server and your credentials. Retrying in 30 seconds.",
        "warning",
      );
    const wait = attempt < 5 ? 1000 * 2 ** attempt : 30_000;
    attempt++;
    await delay(wait, undefined, { signal, ref: false }).catch((error: unknown) => {
      if (!signal.aborted) throw error;
    });
  }
}

function sessions(host: EventHost, options: EventClientOptions) {
  const key = `agntn.events:${options.namespace}`;
  const running = new Map<
    string,
    { stop: () => Promise<void>; change: (mode: EventMode) => void }
  >();
  let current: EventContext | undefined;
  let closing = Promise.resolve();
  let generation = 0;

  function start(
    ctx: EventContext,
    saved: {
      readonly checkpoint: Checkpoint;
      readonly seen: Readonly<Pick<Set<string>, "add" | "has">>;
    },
  ) {
    const { id } = saved.checkpoint;
    let mode = saved.checkpoint.mode;
    const session = ctx.sessionManager.getSessionId();
    const controller = new AbortController();
    const { signal } = controller;
    let cursor = saved.checkpoint.cursor;
    let anchor = ctx.sessionManager.getLeafId();
    function active() {
      if (signal.aborted || session !== ctx.sessionManager.getSessionId()) return false;
      const leaf = ctx.sessionManager.getLeafId();
      if (anchor === leaf) return true;
      if (!ctx.sessionManager.getBranch().some((entry) => entry.id === anchor)) return false;
      anchor = leaf;
      return true;
    }
    function save(
      next: string | null,
      event?: { readonly eventId: string; readonly context?: string },
    ) {
      if (!active() || (!event && cursor === next)) return;
      host.appendEntry(key, { id, mode, cursor: next, ...event });
      anchor = ctx.sessionManager.getLeafId();
      cursor = next;
    }
    const done = listen({
      ctx,
      signal,
      async read(ready) {
        const source = options.resolve(id);
        if (!source)
          throw new EventsUnavailableError("Unknown MCP watch. Check the subscription ID.");
        await readEventStream({
          ...source,
          signal,
          cursor,
          connect: () => open(options.transport, { id, signal }),
          onReady(next) {
            ready();
            save(next);
          },
          onGap() {
            if (active()) ctx.ui.notify("Some MCP events are missing from the replay.", "warning");
          },
          onEvent(event, next) {
            if (!active()) return;
            if (saved.seen.has(event.id)) return save(next);
            const context = deliverEvent(host, { ctx, mode, name: source.name, data: event.data });
            save(next, { eventId: event.id, context });
            saved.seen.add(event.id);
          },
        });
      },
    }).finally(() => {
      if (!signal.aborted) running.delete(id);
    });
    running.set(id, {
      change(next) {
        if (next === mode) return;
        host.appendEntry(key, { id, mode: next, cursor });
        anchor = ctx.sessionManager.getLeafId();
        mode = next;
      },
      stop() {
        controller.abort();
        return done;
      },
    });
  }

  function shutdown() {
    generation++;
    current = undefined;
    const pending = Array.from(running.values(), (watch) => watch.stop());
    running.clear();
    closing = Promise.all([closing, ...pending]).then(() => undefined);
    return closing;
  }

  async function resume(_: unknown, ctx: EventContext) {
    const stopped = shutdown();
    const turn = generation;
    await stopped;
    if (turn !== generation || !isInteractive(ctx)) return;
    current = ctx;
    for (const saved of restore(ctx, key).values()) start(ctx, saved);
  }

  host.on("before_agent_start", (_, ctx) => current && pendingContext(ctx, key));
  host.on("session_start", resume);
  host.on("session_tree", resume);
  host.on("session_shutdown", shutdown);

  const watches: EventWatches = {
    subscribe(id, mode = "notify") {
      if (!current) throw new Error("Follow events in an interactive session");
      if (!id.trim() || !isMode(mode))
        throw new TypeError("Expected a watch ID and notify, context or wake");
      const previous = running.get(id);
      if (previous) return previous.change(mode);
      const saved = restore(current, key).get(id);
      const checkpoint = { id, mode, cursor: saved ? saved.checkpoint.cursor : null };
      host.appendEntry(key, checkpoint);
      start(current, { checkpoint, seen: saved ? saved.seen : new Set<string>() });
    },
    async unsubscribe(id) {
      const watch = running.get(id);
      if (!current || (!watch && !restore(current, key).has(id))) return;
      host.appendEntry(key, id);
      running.delete(id);
      await watch?.stop();
    },
  };
  return { resume, watches };
}

/**
 * Register once in the Pi extension factory, before session_start.
 * @param pi - Pi extension API.
 * @param options - Session namespace, source lookup and transport factory.
 * @returns {EventWatches} Commands for the current branch.
 */
export function registerPiEvents(pi: EventHost, options: EventClientOptions): EventWatches {
  return sessions(pi, options).watches;
}

/**
 * OMP can replace a branch without starting the extension again.
 * @param omp - OMP extension API.
 * @param options - Session namespace, source lookup and transport factory.
 * @returns {EventWatches} Commands for the current branch.
 */
export function registerOmpEvents(omp: OmpEventHost, options: EventClientOptions): EventWatches {
  const { resume, watches } = sessions(omp, options);
  omp.on("session_switch", resume);
  omp.on("session_branch", resume);
  omp.on("session_clear", resume);
  return watches;
}

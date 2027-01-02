import { setTimeout as delay } from "node:timers/promises";

import { Client, type Transport } from "@modelcontextprotocol/client";

import {
  deliverEvent,
  isInteractive,
  type EventContext,
  type EventHost,
  type OmpEventHost,
} from "./event-host.ts";
import { eventsSdk, EventsUnavailableError, readEventStream } from "./event-stream.ts";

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
    const connection = await transport(request.id, request.signal);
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
  readonly read: () => Promise<void>;
}

async function listen({ ctx, signal, read }: Listener) {
  let wait = 1000;
  while (!signal.aborted) {
    try {
      await read();
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof EventsUnavailableError) {
        ctx.ui.notify(error.message, "warning");
        return;
      }
    }
    if (signal.aborted) return;
    if (wait === 1000) ctx.ui.notify("Lost the MCP event stream. Reconnecting...", "warning");
    await delay(wait, undefined, { signal, ref: false }).catch((error: unknown) => {
      if (!signal.aborted) throw error;
    });
    wait = Math.min(wait * 2, 30_000);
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
    const active = () => !signal.aborted && session === ctx.sessionManager.getSessionId();
    function save(next: string | null, eventId?: string) {
      if (!active() || (eventId === undefined && cursor === next)) return;
      const entry = { id, mode, cursor: next };
      host.appendEntry(key, eventId === undefined ? entry : { ...entry, eventId });
      cursor = next;
    }
    const done = listen({
      ctx,
      signal,
      async read() {
        const source = options.resolve(id);
        if (!source)
          throw new EventsUnavailableError("Unknown MCP watch. Check the subscription ID.");
        await readEventStream({
          ...source,
          signal,
          cursor,
          connect: () => open(options.transport, { id, signal }),
          onReady: save,
          onGap() {
            if (active()) ctx.ui.notify("Some MCP events are missing from the replay.", "warning");
          },
          onEvent(event, next) {
            if (!active()) return;
            if (saved.seen.has(event.id)) return save(next);
            deliverEvent(host, { ctx, mode, name: source.name, data: event.data });
            saved.seen.add(event.id);
            save(next, event.id);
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

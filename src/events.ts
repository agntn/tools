import type { ServerExtension, StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import {
  EventsError,
  EventsExtension,
  type EventResult,
  type EventsOptions,
} from "@modelcontextprotocol/server/ext/events";
import type { Static, TObject } from "typebox";
import { Value } from "typebox/value";

import {
  EventReads,
  type EventBackoff,
  type EventCheckContext,
  type EventReadKey,
} from "./event-reads.ts";
import { Type } from "./index.ts";

export type { EventBackoff, EventCheckContext, EventReadKey } from "./event-reads.ts";

/** A page ends at its own cursor, never at the head of the log. */
export interface EventPage<Data> {
  readonly events: readonly {
    readonly eventId: string;
    readonly data: Data;
    readonly timestamp?: string;
  }[];
  readonly cursor: string;
  readonly hasMore?: boolean;
  readonly truncated?: boolean;
  readonly nextPollMs?: number;
}

export type EventCheckResult<Data> = EventPage<Data> | EventBackoff | { readonly forbidden: true };

/** One source for both poll and push. */
export interface EventSource<Input extends TObject, Payload extends TObject> {
  readonly name: string;
  readonly description: string;
  readonly input: Input;
  readonly payload: Payload;
  /** A snapshot can't tell which changes came and went between checks. */
  readonly history: "replayable" | "observed";
  /** Leave this out when two readers might see different data. */
  readonly share?: (args: Static<Input>, principal: string | null) => EventReadKey | undefined;
  readonly check: (
    args: Static<Input>,
    context: EventCheckContext,
  ) => EventCheckResult<Static<Payload>> | Promise<EventCheckResult<Static<Payload>>>;
}

type CheckedPage = EventResult<unknown> | { readonly forbidden: true };

/** Different schemas can sit in the same list without widening their callbacks. */
export interface EventDefinition {
  readonly name: string;
  readonly register: (
    extension: Readonly<Pick<EventsExtension, "registerEvent">>,
    reads: Readonly<Pick<EventReads<CheckedPage>, "read">>,
  ) => void;
}

export type EventOptions = Readonly<
  Pick<EventsOptions, "getPrincipal" | "checkIntervalMs" | "defaultNextPollMs" | "maxSubscriptions">
>;

function standard<Schema extends TObject>(schema: Schema): StandardSchemaWithJSON<Static<Schema>> {
  if (typeof schema !== "object" || schema === null || schema.type !== "object") {
    throw new TypeError("Event input and payload must be Type.Object schemas");
  }
  const json = Object.fromEntries(Object.entries(schema));
  return {
    "~standard": {
      version: 1,
      vendor: "@agntn/tools",
      jsonSchema: { input: () => json, output: () => json },
      validate: (value) =>
        Value.Check(schema, value)
          ? { value }
          : { issues: [{ message: "Value doesn't match the event schema" }] },
    },
  };
}

/** Only errors written here are safe to send to subscribers. */
class EventPageError extends Error {}

function pageCheck<Payload extends TObject>(payload: Payload) {
  const occurrence = Type.Object(
    {
      eventId: Type.String({ minLength: 1 }),
      data: payload,
      timestamp: Type.Optional(Type.String({ format: "date-time" })),
    },
    { additionalProperties: false },
  );
  const schema = Type.Object(
    {
      events: Type.Array(occurrence),
      cursor: Type.String({ minLength: 1 }),
      truncated: Type.Optional(Type.Boolean()),
      hasMore: Type.Optional(Type.Boolean()),
      nextPollMs: Type.Optional(Type.Integer({ minimum: 0 })),
    },
    { additionalProperties: false },
  );
  return (result: EventCheckResult<unknown>, ctx: EventCheckContext) => {
    if ("retryAfterMs" in result) return backoff(result.retryAfterMs);
    ctx.signal.throwIfAborted();
    if ("forbidden" in result) return { forbidden: true } as const;
    if (result.events.length > ctx.maxEvents) throw new EventPageError("Too many events");
    const page: unknown = JSON.parse(JSON.stringify(result));
    if (!Value.Check(schema, page) || page.events.length > ctx.maxEvents) {
      throw new EventPageError("Invalid event page");
    }
    if ((page.hasMore || page.events.length > 0) && page.cursor === ctx.cursor) {
      throw new EventPageError("Event page didn't advance its cursor");
    }
    return page;
  };
}

function backoff(retryAfterMs: number) {
  if (!Number.isSafeInteger(retryAfterMs) || retryAfterMs <= 0) {
    throw new EventPageError("Expected a positive retryAfterMs");
  }
  return { retryAfterMs };
}

/**
 * Check a whole page before the SDK can skip a bad row and advance past it.
 *
 * @param source - Schemas and upstream read.
 * @returns {EventDefinition} An event for `createEventExtensions`.
 * @throws {TypeError} For non-object schemas or an invalid source.
 */
export function defineEvent<const Input extends TObject, const Payload extends TObject>(
  source: EventSource<Input, Payload>,
): EventDefinition {
  const { name, description, history, share, check } = source;
  if (![name, description].every((text) => typeof text === "string" && text.trim())) {
    throw new TypeError("An event needs a name and a description");
  }
  if (typeof check !== "function") throw new TypeError("An event needs a check function");
  if (share !== undefined && typeof share !== "function") {
    throw new TypeError("Event share must be a function");
  }
  if (history !== "observed" && history !== "replayable") {
    throw new TypeError('Event history must be "observed" or "replayable"');
  }
  const inputSchema = standard(source.input);
  const payloadSchema: StandardSchemaWithJSON = standard(source.payload);
  const checkedPage = pageCheck<TObject>(source.payload);
  return {
    name,
    register(extension, reads) {
      extension.registerEvent(name, {
        description,
        inputSchema,
        payloadSchema,
        delivery: { webhook: false },
        _meta: { "dev.agntn/history": history },
        async check({ principal, maxEvents = 100, maxAgeMs, signal }, args, cursor) {
          const ctx = { principal, maxEvents, maxAgeMs, signal, cursor };
          const result = await read(args, ctx);
          if ("forbidden" in result) throw new EventsError("forbidden", "Event access denied");
          if ("retryAfterMs" in result) {
            throw new EventsError("resourceExhausted", "Event source rate limited", {
              retryAfterMs: result.retryAfterMs,
            });
          }
          return result;
        },
      });

      function read(args: Static<Input>, ctx: EventCheckContext) {
        return reads.read(
          () => share?.(args, ctx.principal),
          { ...ctx, name },
          async (signal) => {
            const context = { ...ctx, signal };
            try {
              return checkedPage(await check(args, context), context);
            } catch (error) {
              signal.throwIfAborted();
              if (error instanceof EventPageError) throw error;
              throw new Error("Event source failed to return a complete page");
            }
          },
        );
      }
    },
  };
}

/**
 * Build once outside the server factory. Each call owns its reads.
 *
 * @param events - Sources to serve together.
 * @param options - Subscriber identity, polling cadence and capacity.
 * @returns {readonly ServerExtension[]} No extension for an empty list.
 * @throws {TypeError} For duplicate event names or invalid options.
 */
export function createEventExtensions(
  events: readonly EventDefinition[],
  options: EventOptions = {},
): readonly ServerExtension[] {
  if (!Array.isArray(events as unknown)) throw new TypeError("Expected a list of events");
  const { getPrincipal, checkIntervalMs, defaultNextPollMs, maxSubscriptions } = options;
  if (getPrincipal !== undefined && typeof getPrincipal !== "function") {
    throw new TypeError("getPrincipal must be a function");
  }
  const extension = new EventsExtension({
    getPrincipal,
    checkIntervalMs,
    defaultNextPollMs,
    maxSubscriptions,
  });
  if (events.length === 0) return [];
  const names = new Set<string>();
  const reads = new EventReads<CheckedPage>();
  for (const event of events) {
    if (names.has(event.name)) throw new TypeError(`Duplicate event: ${event.name}`);
    names.add(event.name);
    event.register(extension, reads);
  }
  return [extension];
}

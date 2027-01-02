import type { ServerExtension, StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import {
  EventsError,
  EventsExtension,
  type EventResult,
  type EventsOptions,
  type WebhookRedelivery,
} from "@modelcontextprotocol/server/ext/events";
import type { Static, TObject } from "typebox";
import { Value } from "typebox/value";

import { dispatch, type DispatchJob } from "./events/dispatch.ts";
import { openAiEvents } from "./events/openai.ts";
import { webhookOptions, type EventWebhook } from "./events/webhook.ts";
import {
  EventReads,
  type EventBackoff,
  type EventCheckContext,
  type EventReadKey,
} from "./events/reads.ts";
import { Type } from "./index.ts";

export type { EventBackoff, EventCheckContext, EventReadKey } from "./events/reads.ts";
export type { EventWebhook } from "./events/webhook.ts";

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

/** All delivery modes read the same source. */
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

type CheckedPage = (EventResult<unknown> & { cursor: string }) | { readonly forbidden: true };

/** A scheduler supplies the same principal and cursor as a live subscription. */
export interface RegisteredEvent {
  readonly name: string;
  readonly description: string;
  readonly history: "observed" | "replayable";
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly payloadSchema: Readonly<Record<string, unknown>>;
  readonly check: (args: unknown, context: EventCheckContext) => Promise<EventCheckResult<unknown>>;
}

type Registration = Readonly<Pick<EventReads<CheckedPage>, "read">> & {
  readonly profile?: "openai" | "sdk";
  readonly expose?: (event: RegisteredEvent) => void;
  readonly scheduled?: {
    readonly start: (signal: AbortSignal) => void;
    readonly first: (signal: AbortSignal) => boolean;
    readonly maxEvents: number;
    readonly checkpoint: (
      id: string,
      page: EventPage<unknown>,
      context: EventCheckContext,
    ) => boolean;
  };
};

function pageLimit(schedule: Registration["scheduled"], maxEvents: number) {
  return Math.min(schedule?.maxEvents ?? maxEvents, maxEvents);
}

/** Different schemas can sit in the same list without widening their callbacks. */
export interface EventDefinition {
  readonly name: string;
  readonly register: (
    extension: Readonly<Pick<EventsExtension, "registerEvent">>,
    reads: Registration,
  ) => void;
}

export type EventOptions = Readonly<
  Pick<EventsOptions, "getPrincipal" | "checkIntervalMs" | "defaultNextPollMs" | "maxSubscriptions">
> & { readonly webhook?: EventWebhook };

function delivery(profile: Registration["profile"]) {
  if (profile === "openai") return { poll: false, push: false } as const;
  return profile === "sdk" ? {} : ({ webhook: false } as const);
}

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
  const { input, payload } = source;
  const inputSchema = standard(input);
  const payloadSchema: StandardSchemaWithJSON = standard(payload);
  const checkedPage = pageCheck<TObject>(payload);
  function validateIds(result: EventPage<unknown>, profile: Registration["profile"]) {
    if (
      profile === "openai" &&
      result.events.some(({ eventId }) => !/^[\x21-\x7E]+$/u.test(eventId))
    ) {
      throw new EventPageError("Webhook event IDs must be printable ASCII without spaces");
    }
  }
  return {
    name,
    register(extension, reads) {
      reads.expose?.({
        name,
        description,
        history,
        inputSchema: inputSchema["~standard"].jsonSchema.input({ target: "draft-2020-12" }),
        payloadSchema: payloadSchema["~standard"].jsonSchema.output({ target: "draft-2020-12" }),
        async check(args, context) {
          if (!Value.Check(input, args))
            throw new EventsError("invalidParams", "Invalid event arguments");
          if (!Number.isSafeInteger(context.maxEvents) || context.maxEvents < 1) {
            throw new RangeError("Expected a positive maxEvents");
          }
          return await read(args, context);
        },
      });
      extension.registerEvent(name, {
        description,
        inputSchema,
        payloadSchema,
        delivery: delivery(reads.profile),
        _meta: { "dev.agntn/history": history },
        onSubscribe({ mode, signal }) {
          if (mode === "webhook") reads.scheduled?.start(signal);
        },
        async check(context, args, cursor) {
          const { principal, maxEvents = 100, maxAgeMs, signal } = context;
          const schedule = context.mode === "webhook" ? reads.scheduled : undefined;
          if (schedule && !schedule.first(signal)) return { cursor, events: [] };
          const ctx = {
            principal,
            maxEvents: pageLimit(schedule, maxEvents),
            maxAgeMs,
            signal,
            cursor,
          };
          const result = await read(args, ctx);
          if ("forbidden" in result) throw new EventsError("forbidden", "Event access denied");
          if ("retryAfterMs" in result) {
            throw new EventsError("resourceExhausted", "Event source rate limited", {
              retryAfterMs: result.retryAfterMs,
            });
          }
          validateIds(result, reads.profile);
          if (schedule) {
            const truncated = schedule.checkpoint(context.subscriptionId, result, ctx);
            return { cursor: cursor ?? result.cursor, truncated, events: [] };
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
 * @param options - Subscriber identity, delivery modes, polling cadence and capacity.
 * @returns {readonly ServerExtension[]} No extension for an empty list.
 * @throws {TypeError} For duplicate event names or invalid options.
 */
export function createEventExtensions(
  events: readonly EventDefinition[],
  options: EventOptions = {},
): readonly ServerExtension[] {
  return createEventRegistry(events, options).extensions;
}

function sdkEvents(options: EventOptions) {
  const { getPrincipal, checkIntervalMs, defaultNextPollMs, maxSubscriptions } = options;
  if (getPrincipal !== undefined && typeof getPrincipal !== "function") {
    throw new TypeError("getPrincipal must be a function");
  }
  const delivery = webhookOptions(options.webhook, getPrincipal);
  const extension = new EventsExtension({
    getPrincipal,
    checkIntervalMs,
    defaultNextPollMs,
    maxSubscriptions,
    ...delivery,
  });
  return { extension, delivery };
}

export interface EventRegistry {
  readonly extensions: readonly ServerExtension[];
  readonly sources: readonly RegisteredEvent[];
  readonly dispatch: (job: DispatchJob) => Promise<EventCheckResult<unknown> | undefined>;
  readonly redeliver: (message: WebhookRedelivery) => Promise<void>;
  readonly settled: (signal?: AbortSignal) => Promise<void>;
}

/**
 * Scheduled checks share live reads and backoff within one registry.
 *
 * @param events - Sources to serve together.
 * @param options - Subscriber identity, delivery modes, polling cadence and capacity.
 * @returns {EventRegistry} The extensions, sources and a wait for outstanding deliveries.
 */
export function createEventRegistry(
  events: readonly EventDefinition[],
  options: EventOptions = {},
): EventRegistry {
  if (!Array.isArray(events as unknown)) throw new TypeError("Expected a list of events");
  const { extension, delivery } = sdkEvents(options);
  const names = new Set<string>();
  const sources: RegisteredEvent[] = [];
  const reads = new EventReads<CheckedPage>();
  const profile = options.webhook && (options.webhook.profile ?? "sdk");
  const scheduled = { ...delivery, openai: profile === "openai" };
  const registration: Registration = {
    read: reads.read.bind(reads),
    profile,
    expose: (event) => sources.push(event),
  };
  for (const event of events) {
    if (names.has(event.name)) throw new TypeError(`Duplicate event: ${event.name}`);
    names.add(event.name);
    event.register(extension, registration);
  }
  const extensions: readonly ServerExtension[] = events.length
    ? [profile === "openai" ? openAiEvents(extension) : extension]
    : [];
  return {
    extensions,
    sources: Object.freeze(sources),
    dispatch: (job) => dispatch(job, sources, scheduled),
    redeliver: (message) => extension.redeliver(message),
    settled: (signal?: AbortSignal) => extension.settled({ signal }),
  };
}

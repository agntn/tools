import type { D1Client } from "@agntn/databases/d1";
import type { WebhookSubscriptionRecord } from "@modelcontextprotocol/server/ext/events";

export type Database = Pick<D1Client<string | number>, "all" | "run">;

export interface Job {
  readonly grant: Readonly<Omit<WebhookSubscriptionRecord, "previousSecret" | "arguments">> & {
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly previousSecret?: Readonly<WebhookSubscriptionRecord["previousSecret"]>;
  };
  readonly cursor: string | null;
  readonly floor?: number;
  readonly pending?: {
    /** A terminal control has no next page. */
    readonly cursor: string | null;
    readonly delay: number;
    readonly messages: readonly { readonly body: string; readonly webhookId: string }[];
  };
}

interface Row {
  readonly subscription: string;
  readonly checkpoint: string;
}

type Checkpoint = Omit<Job, "grant">;

export interface Claim {
  readonly expired: boolean;
  readonly load: () => Promise<Job>;
  readonly active: () => Promise<boolean>;
  readonly save: (job: Job, dueAt?: number) => Promise<boolean>;
  /** A partial delivery may already have checkpointed a shorter suffix. */
  readonly defer: (dueAt: number) => Promise<boolean>;
  readonly remove: () => Promise<boolean>;
}

export interface Store {
  readonly migrate: () => Promise<void>;
  readonly get: (id: string) => Promise<Job | undefined>;
  readonly put: (grant: Job["grant"], initial: Job | undefined) => Promise<void>;
  readonly delete: (id: string) => Promise<boolean>;
  readonly listByName: (name: string) => AsyncIterable<WebhookSubscriptionRecord>;
  readonly due: (limit: number) => Promise<readonly string[]>;
  readonly claim: (id: string, leaseMs: number) => Promise<Claim | undefined>;
}

const eligibleAt = "max(lease_until, min(due_at, expires_at))";
const owned = "id = ? AND lease = ? AND lease_until > ?";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Reserve space for the encrypted grant, the lease and SQLite's record header. */
const maxCheckpoint = 1_600_000;

async function pack(value: Job["grant"] | Checkpoint) {
  const bytes = encoder.encode(JSON.stringify(value));
  if (bytes.length < 1_100_000) return bytes;
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Keep the grant and checkpoint separately authenticated so rotation never overwrites a delivery.
 *
 * @param database - SQLite or D1 client supporting writes with RETURNING.
 * @param key - Host-provisioned AES-GCM key shared by the workers.
 * @returns {object} Subscription storage and leased delivery checkpoints.
 */
export function jobStore(database: Readonly<Database>, key: CryptoKey): Store {
  async function seal(context: string, value: Job["grant"] | Checkpoint) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(context) },
      key,
      await pack(value),
    );
    const text = iv.toBase64() + new Uint8Array(encrypted).toBase64();
    const limit = "principal" in value ? 380_000 : maxCheckpoint;
    if (text.length > limit) throw new RangeError("Webhook job exceeds D1 storage limits");
    return text;
  }

  async function open<T>(context: string, value: string): Promise<T> {
    try {
      const bytes = Uint8Array.fromBase64(value);
      const plaintext = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: encoder.encode(context) },
        key,
        bytes.subarray(12),
      );
      const clear = new Uint8Array(plaintext);
      if (clear[0] !== 0x1f) return JSON.parse(decoder.decode(clear)) as T;
      const stream = new Blob([clear]).stream().pipeThrough(new DecompressionStream("gzip"));
      return JSON.parse(await new Response(stream).text()) as T;
    } catch {
      throw new Error("Cannot decrypt webhook job");
    }
  }

  async function decode(id: string, row: Row): Promise<Job> {
    const [grant, checkpoint] = await Promise.all([
      open<Job["grant"]>(`subscription:${id}`, row.subscription),
      open<Checkpoint>(`checkpoint:${id}`, row.checkpoint),
    ]);
    return { grant, ...checkpoint };
  }

  function checkpoint(id: string, { cursor, pending, floor }: Job) {
    return seal(`checkpoint:${id}`, { cursor, pending, floor });
  }

  async function matched(sql: string, params: readonly (string | number)[]) {
    return (await database.all(sql, params)).length !== 0;
  }

  async function initialize() {
    await database.run(`CREATE TABLE IF NOT EXISTS agntn_tools_webhook_jobs (
        id TEXT PRIMARY KEY NOT NULL,
        subscription TEXT NOT NULL,
        checkpoint TEXT NOT NULL,
        resume TEXT,
        expires_at INTEGER NOT NULL,
        due_at INTEGER NOT NULL,
        lease TEXT,
        lease_until INTEGER NOT NULL DEFAULT 0
      )`);
    await database.run(`CREATE INDEX IF NOT EXISTS agntn_tools_webhook_due
        ON agntn_tools_webhook_jobs (${eligibleAt}, id)`);
  }

  let ready: Promise<void> | undefined;
  function migrate() {
    ready ??= initialize().catch((error: unknown) => {
      ready = undefined;
      throw error;
    });
    return ready;
  }

  return {
    migrate,

    async get(id: string): Promise<Job | undefined> {
      await migrate();
      const [row] = await database.all<Row>(
        "SELECT subscription, checkpoint FROM agntn_tools_webhook_jobs WHERE id = ?",
        [id],
      );
      return row && (await decode(id, row));
    },

    async put(grant: Job["grant"], initial: Job | undefined) {
      await migrate();
      const { id, expiresAt } = grant;
      const subscription = await seal(`subscription:${id}`, grant);
      if (initial) {
        await database.run(
          `INSERT INTO agntn_tools_webhook_jobs (id, subscription, checkpoint, expires_at, due_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET subscription = excluded.subscription,
             checkpoint = coalesce(resume, checkpoint), resume = NULL,
             expires_at = excluded.expires_at, lease = NULL, lease_until = 0`,
          [id, subscription, await checkpoint(id, initial), expiresAt, Date.now()],
        );
        return;
      }
      const renewed = await matched(
        `UPDATE agntn_tools_webhook_jobs SET subscription = ?, expires_at = ?, lease = NULL,
           checkpoint = coalesce(resume, checkpoint), resume = NULL,
           lease_until = 0 WHERE id = ? RETURNING id`,
        [subscription, expiresAt, id],
      );
      if (!renewed) throw new Error("Webhook subscription no longer exists");
    },

    async delete(id: string) {
      await migrate();
      return matched("DELETE FROM agntn_tools_webhook_jobs WHERE id = ? RETURNING id", [id]);
    },

    async *listByName(name) {
      await migrate();
      let after = "";
      for (;;) {
        const rows = await database.all<{ id: string; subscription: string }>(
          "SELECT id, subscription FROM agntn_tools_webhook_jobs WHERE id > ? ORDER BY id LIMIT 32",
          [after],
        );
        if (!rows.length) return;
        for (const { id, subscription } of rows) {
          const grant = await open<WebhookSubscriptionRecord>(`subscription:${id}`, subscription);
          if (grant.name === name) yield grant;
          after = id;
        }
      }
    },

    async due(limit: number): Promise<readonly string[]> {
      await migrate();
      const rows = await database.all<{ id: string }>(
        `SELECT id FROM agntn_tools_webhook_jobs WHERE ${eligibleAt} <= ? ORDER BY ${eligibleAt}, id LIMIT ?`,
        [Date.now(), limit],
      );
      return rows.map(({ id }) => id);
    },

    async claim(id: string, leaseMs: number) {
      await migrate();
      const lease = crypto.randomUUID();
      const now = Date.now();
      const [row] = await database.all<Row & { expires_at: number }>(
        `UPDATE agntn_tools_webhook_jobs SET lease = ?, lease_until = ?
         WHERE id = ? AND ${eligibleAt} <= ? RETURNING subscription, checkpoint, expires_at`,
        [lease, now + leaseMs, id, now],
      );
      if (!row) return undefined;
      return {
        expired: row.expires_at <= now,
        load: () => decode(id, row),
        active() {
          return matched(`SELECT id FROM agntn_tools_webhook_jobs WHERE ${owned}`, [
            id,
            lease,
            Date.now(),
          ]);
        },
        async save(job: Job, dueAt?: number) {
          const state = await checkpoint(id, job);
          if (dueAt === undefined) {
            return await matched(
              `UPDATE agntn_tools_webhook_jobs SET checkpoint = ?,
               resume = CASE WHEN ? THEN checkpoint END WHERE ${owned} RETURNING id`,
              [state, Number(job.pending?.cursor === null), id, lease, Date.now()],
            );
          }
          return await matched(
            `UPDATE agntn_tools_webhook_jobs SET checkpoint = ?, due_at = ?, lease = NULL,
               lease_until = 0 WHERE ${owned} RETURNING id`,
            [state, dueAt, id, lease, Date.now()],
          );
        },
        defer(dueAt: number) {
          return matched(
            `UPDATE agntn_tools_webhook_jobs SET due_at = ?, lease = NULL, lease_until = 0
             WHERE ${owned} RETURNING id`,
            [dueAt, id, lease, Date.now()],
          );
        },
        remove() {
          return matched(`DELETE FROM agntn_tools_webhook_jobs WHERE ${owned} RETURNING id`, [
            id,
            lease,
            Date.now(),
          ]);
        },
      };
    },
  };
}

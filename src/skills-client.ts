import type { Client } from "@modelcontextprotocol/client";
import { SkillsClient, SkillVerificationError } from "@modelcontextprotocol/client/ext/skills";

import { sanitizeLine, sanitizeText } from "./escapes.ts";

interface SkillContext {
  readonly hasUI: boolean;
  readonly skills?: readonly { readonly name: string }[];
  readonly sessionManager: { readonly getSessionId: () => string };
  readonly ui: {
    /* oxlint-disable-next-line typescript/prefer-readonly-parameter-types -- Pi and OMP require a mutable array. */
    readonly select: (title: string, options: string[]) => Promise<string | undefined>;
    readonly confirm: (title: string, message: string) => Promise<boolean>;
    readonly notify: (message: string, type: "info" | "error") => void;
  };
}

type Handler = (args: string, ctx: SkillContext) => Promise<void>;

/** Neither host needs the other's types. */
export interface SkillHost {
  readonly registerCommand: (
    name: string,
    command: { readonly description: string; readonly handler: Handler },
  ) => void;
  readonly getCommands: () => readonly { readonly name: string; readonly source: string }[];
  readonly sendMessage: (
    message: { readonly customType: string; readonly content: string; readonly display: boolean },
    options: { readonly deliverAs: "nextTurn" },
  ) => void;
}

interface Entry {
  readonly server: string;
  readonly uri: string;
  readonly name: string;
  readonly description: string;
  readonly dynamic: boolean;
  readonly read: (ref?: string) => Promise<{ uri: string; text: string }>;
}

interface Catalog {
  readonly server: string;
  readonly entries: (uri?: string) => Promise<Entry[]>;
}

function catalog(server: string, client: Client) {
  if (!/^[\w.-]+$/.test(server)) throw new TypeError("Use a short server name without spaces");
  const sdk = new SkillsClient(client);
  return {
    server,
    async entries(uri?: string) {
      if (!sdk.supported || !client.getServerCapabilities()?.resources) {
        throw new Error("Server doesn't advertise MCP Skills and resources");
      }
      const skills = uri ? [(await sdk.get(uri)).skill] : (await sdk.list()).skills;
      return skills.map((skill): Entry => ({
        server,
        uri: skill.uri,
        name: skill.frontmatter.name,
        description: skill.frontmatter.description,
        dynamic: skill.resources === "dynamic",
        async read(ref?: string) {
          const file = await sdk.read(skill, ref);
          if (!file.verified) throw new Error("Missing file digest");
          const text = ref ? file.text : file.body;
          if (text === undefined) throw new Error("Only text can go into the conversation");
          return { uri: file.uri, text };
        },
      }));
    },
  };
}

function failure(error: unknown) {
  if (error instanceof SkillVerificationError) return `Skill verification failed: ${error.reason}`;
  return error instanceof Error ? sanitizeLine(error.message) : "MCP skill request failed";
}

function installed(host: SkillHost, ctx: SkillContext) {
  const names = new Set(ctx.skills?.map((skill) => skill.name));
  for (const command of host.getCommands()) {
    if (command.source === "skill") names.add(command.name.replace(/^skill:/, ""));
  }
  return names;
}

interface Selection {
  readonly args: string;
  readonly ctx: SkillContext;
  readonly local: ReadonlySet<string>;
}

async function choose(catalogs: ReadonlyMap<string, Catalog>, { args, ctx, local }: Selection) {
  if (args) {
    const [server, uri, extra] = args.split(/\s+/);
    const source = server && catalogs.get(server);
    if (!source || !uri || extra) throw new Error("Use /mcp-skill <server> <URI>");
    const [entry] = await source.entries(uri);
    if (entry && local.has(entry.name)) throw new Error(`The host already has ${entry.name}`);
    return entry;
  }
  return pick(catalogs, { ctx, local });
}

async function pick(
  catalogs: ReadonlyMap<string, Catalog>,
  { ctx, local }: Omit<Selection, "args">,
) {
  const pages = await Promise.all(
    Array.from(catalogs.values(), async (source) => {
      try {
        return await source.entries();
      } catch (error) {
        ctx.ui.notify(`${source.server}: ${failure(error)}`, "error");
        return [];
      }
    }),
  );
  const choices = new Map<string, Entry>();
  for (const entries of pages) {
    for (const entry of entries) {
      if (local.has(entry.name)) continue;
      const label = `${entry.server}: ${entry.name} (${entry.uri}) ${entry.description}`;
      choices.set(`${choices.size + 1}. ${sanitizeLine(label)}`, entry);
    }
  }
  if (!choices.size) {
    ctx.ui.notify("No additional MCP skills available", "info");
    return;
  }
  const selected = await ctx.ui.select("MCP skills", [...choices.keys()]);
  return selected ? choices.get(selected) : undefined;
}

async function load(entry: Entry, options: { readonly ref?: string; readonly ctx: SkillContext }) {
  const { ctx, ref } = options;
  if (entry.dynamic) throw new Error("Can't verify a dynamic skill without file digests");
  const origin = `${entry.server}: ${sanitizeLine(entry.uri)}`;
  const detail = ref ? new URL(ref, entry.uri).href : `${entry.name}: ${entry.description}`;
  const approved = await ctx.ui.confirm(
    ref ? "Read a skill file?" : "Activate this MCP skill?",
    `${origin}\n${sanitizeLine(detail)}\nSend verified text to the model on the next turn? This grants no permission to run scripts.`,
  );
  if (!approved) return;
  const result = await entry.read(ref);
  const title = ref ? `reference ${sanitizeLine(result.uri)}` : "skill";
  return `External MCP ${title} from ${origin}\nNo permission to run scripts or load other skills.\n\n${sanitizeText(result.text)}`;
}

/**
 * Register /mcp-skill and /mcp-skill-file once per extension.
 *
 * @param host - Pi or OMP extension API.
 * @param servers - Connected clients keyed by host-assigned labels.
 * @throws {TypeError} For invalid server labels.
 */
export function registerMcpSkills(
  host: SkillHost,
  servers: Readonly<Record<string, Client>>,
): void {
  const catalogs = new Map(
    Object.entries(servers).map(([name, client]) => [name, catalog(name, client)]),
  );
  const active = new Map<string, Entry>();

  function current(session: string, ref: string) {
    if (!ref) throw new Error("Use /mcp-skill-file <path>");
    const entry = active.get(session);
    if (!entry) throw new Error("Choose a skill with /mcp-skill first");
    return entry;
  }

  function command(kind: "skill" | "file"): Handler {
    return async (input, ctx) => {
      const session = ctx.sessionManager.getSessionId();
      const args = input.trim();
      try {
        if (!ctx.hasUI) throw new Error("MCP skills need interactive approval");
        const entry =
          kind === "file"
            ? current(session, args)
            : await choose(catalogs, { args, ctx, local: installed(host, ctx) });
        if (!entry) return;
        const content = await load(entry, { ctx, ref: kind === "file" ? args : undefined });
        if (!content) return;
        if (session !== ctx.sessionManager.getSessionId()) throw new Error("The session changed");
        host.sendMessage(
          { customType: "mcp-skill", display: true, content },
          { deliverAs: "nextTurn" },
        );
        if (kind === "skill") active.set(session, entry);
      } catch (error) {
        ctx.ui.notify(failure(error), "error");
      }
    };
  }

  host.registerCommand("mcp-skill", {
    description: "Choose a remote skill or give its server and URI",
    handler: command("skill"),
  });
  host.registerCommand("mcp-skill-file", {
    description: "Read a file from the last MCP skill you approved",
    handler: command("file"),
  });
}

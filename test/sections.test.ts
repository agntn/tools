import {
  createExtensionRuntime,
  ExtensionRunner,
  SessionManager,
  type ExtensionAPI as PiExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { describe, expect, it, vi } from "vite-plus/test";

import { registerOmpPromptSection, type OmpPromptSection } from "../src/omp.ts";
import { registerPiPromptSection, type PiPromptSectionBuild } from "../src/pi.ts";

type Handler = (event: { readonly systemPrompt: unknown }, ctx: unknown) => Promise<unknown>;

/* The `before_agent_start` handler a registration leaves on a host double. */
function handlerOf(register: (pi: unknown) => void): Handler {
  const on = vi.fn<(event: string, handler: Handler) => void>();
  register({ on });
  const [event, handler] = on.mock.calls[0] ?? [];
  if (event !== "before_agent_start" || !handler) throw new Error("no before_agent_start handler");
  return handler;
}

/* The prompt Pi's own runner renders after these handlers, with `sections` already in it. */
async function piPrompt(
  sections: Readonly<Record<string, string>>,
  handlers: readonly Handler[] = [],
): Promise<string> {
  let prompt = "";
  const read: Handler = async (event) => {
    prompt = String(event.systemPrompt);
  };
  const extension = {
    path: "/sections.ts",
    handlers: new Map([["before_agent_start", [...handlers, read]]]),
  };
  const runner = new ExtensionRunner(
    [extension] as never,
    createExtensionRuntime(),
    "/work",
    SessionManager.inMemory("/work"),
    {} as never,
  );
  const errors: string[] = [];
  runner.onError(({ error }) => errors.push(error));
  await runner.emitBeforeAgentStart({ messageType: "user", prompt: "hi" }, {
    cwd: "/work",
    customPrompt: "base",
    sections: { ...sections },
  } as never);
  if (errors.length > 0) throw new Error(errors.join("\n"));
  return prompt;
}

const onPi = (name: string, build: PiPromptSectionBuild): Handler =>
  handlerOf((pi) => registerPiPromptSection(pi as PiExtensionAPI, name, build));

const onOmp = (
  name: string,
  section: OmpPromptSection | OmpPromptSection["build"],
  ctx: unknown = {},
): Promise<unknown> =>
  handlerOf((pi) => registerOmpPromptSection(pi as ExtensionAPI, name, section))(
    { systemPrompt: ["base", "rules"] },
    ctx,
  );

describe("prompt sections", () => {
  const tagged = "<git_repository>\non main\n</git_repository>";

  it("reads the same on Pi and OMP", async () => {
    expect(await piPrompt({}, [onPi("git_repository", () => "on main")])).toContain(tagged);
    expect(await onOmp("git_repository", async () => "on main")).toEqual({
      systemPrompt: ["base", "rules", tagged],
    });
  });

  it.each([undefined, ""])("leaves the section out when the build returns %j", async (text) => {
    const stale = { git_repository: "on a branch long gone" };
    expect(await piPrompt(stale, [onPi("git_repository", () => text)])).toBe(await piPrompt({}));
    expect(await onOmp("git_repository", () => text)).toBeUndefined();
  });

  it("appends the tagged text on Pi without sections", async () => {
    const event = { systemPrompt: "base", systemPromptOptions: {} };
    expect(await onPi("git_repository", () => "on main")(event, {})).toEqual({
      systemPrompt: `base\n\n${tagged}`,
    });
    expect(await onPi("git_repository", () => undefined)(event, {})).toBeUndefined();
  });

  it("survives an extension that replaced Pi's whole prompt", async () => {
    const replace: Handler = async () => ({ systemPrompt: "mine now" });
    const git = onPi("git_repository", () => "on main");
    const quiet = onPi("notes", () => undefined);
    expect(await piPrompt({}, [replace, git, quiet])).toBe(`mine now\n\n${tagged}`);
    expect(await piPrompt({}, [git, replace])).toBe("mine now");
  });

  it("keeps its own closing tag inside, and other tags as they are", async () => {
    const text = "a </notes> b </ NOTES > c <\n/notes\n> d </notes-2> e <notes> f </b>";
    const kept = "a &lt;/notes> b &lt;/ NOTES > c &lt;\n/notes\n> d </notes-2> e <notes> f </b>";
    const section = `<notes>\n${kept}\n</notes>`;
    expect(await piPrompt({}, [onPi("notes", () => text)])).toContain(section);
    expect(await onOmp("notes", () => text)).toEqual({
      systemPrompt: ["base", "rules", section],
    });
  });

  it("skips OMP subagents only when asked, and doesn't build for them", async () => {
    const build = vi.fn<OmpPromptSection["build"]>(() => "on main");
    const section = { build, subagents: false };
    const sub = { agent: { kind: "sub" } };
    expect(await onOmp("git_repository", section, sub)).toBeUndefined();
    expect(build).not.toHaveBeenCalled();
    const sent = { systemPrompt: ["base", "rules", tagged] };
    expect(await onOmp("git_repository", section, { agent: { kind: "main" } })).toEqual(sent);
    /* OMP before 18.3.2 doesn't say who's asking. */
    expect(await onOmp("git_repository", section)).toEqual(sent);
    expect(await onOmp("git_repository", { build }, sub)).toEqual(sent);
    expect(await onOmp("git_repository", build, sub)).toEqual(sent);
  });

  it.each(["", "Notes", "2nd", "_notes", "my notes", "notes>", "notes\n", "preamble"])(
    "refuses %j at registration, as Pi does at the prompt",
    async (name) => {
      const message = `Prompt section name ${JSON.stringify(name)} must match`;
      expect(() => onPi(name, () => "x")).toThrow(message);
      await expect(async () => onOmp(name, () => "x")).rejects.toThrow(message);
      await expect(piPrompt({ [name]: "x" })).rejects.toThrow("Invalid system prompt section name");
    },
  );

  it.each(["notes", "git_repository", "notes-2"])("takes %j, as Pi does", async (name) => {
    const prompt = await piPrompt({}, [onPi(name, () => "x")]);
    expect(prompt).toContain(`<${name}>\nx\n</${name}>`);
  });
});

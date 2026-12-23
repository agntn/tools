/**
 * OMP adapter: registers {@link ToolDefinition}s on an OMP `ExtensionAPI`.
 *
 * Only types come from `@oh-my-pi/pi-coding-agent`. Rows are drawn here as plain
 * `{ render(width) }` objects, the one shape every OMP from 18 on draws.
 */

import type {
  AgentToolResult,
  ExtensionAPI,
  Theme,
  ToolDefinition as OmpToolDefinition,
  ToolRenderResultOptions,
} from "@oh-my-pi/pi-coding-agent";

import { throwWithCauses } from "./causes.ts";
import { wrapRuns } from "./cells.ts";
import { sanitizeText } from "./escapes.ts";
import {
  indexTools,
  invokeTool,
  sanitizeLine,
  wireSchema,
  type ToolDefinition,
  type ToolEffect,
} from "./index.ts";
import { hostContext } from "./updates.ts";

type Component = ReturnType<NonNullable<OmpToolDefinition["renderCall"]>>;

/** Glyphs a theme carries: on the theme itself before OMP 19.2, under `symbols` since. */
interface ThemeGlyphs {
  readonly symbol: (key: string) => string;
  readonly spinnerFrames: readonly string[];
}

/** The part of a host result a renderer reads. */
export interface OmpResultView {
  readonly details?: unknown;
  readonly isError?: boolean;
}

/** Per-tool renderer overrides, drawn with the host theme. */
export interface OmpRenderers {
  /** One-line summary of the arguments after the title. Sanitized by the adapter. */
  describeCall?(args: Readonly<Record<string, unknown>>): unknown;
  /** Replaces the whole call line, `describeCall` included. It owns sanitizing what it draws. */
  renderCall?: OmpToolDefinition["renderCall"];
  /** Short metadata after the badge, one entry per fact. Each entry is sanitized. */
  describeResult?(result: OmpResultView): readonly unknown[];
  /** Replaces the status line and the answer under it. It owns sanitizing what it draws. */
  renderResult?: OmpToolDefinition["renderResult"];
}

export interface OmpToolOptions {
  /** @deprecated Ignored. OMP 19.2 stopped exporting `Text`, so the adapter draws its own rows. */
  readonly Text?: unknown;
  /**
   * Leave it out: since OMP 19.1 each tool is a `bash` command with one line in the catalog.
   * `"essential"` puts every full schema on every request.
   */
  readonly loadMode?: OmpToolDefinition["loadMode"];
  /** Status-line renderers by tool name. */
  readonly renderers?: Readonly<Record<string, OmpRenderers>>;
}

/** Answer lines in a collapsed row, as many as OMP's own MCP tools get. */
const COLLAPSED_LINES = 4;

/** OMP has no destructive tier, and `exec` stays for tools that really start processes. */
const APPROVAL: Record<ToolEffect, "read" | "write" | "exec"> = {
  read: "read",
  write: "write",
  destructive: "write",
  exec: "exec",
};

/** Lets a misspelled key reach the core. OMP's extension types don't list the field. */
const KEEP_UNKNOWN_KEYS = { lenientArgValidation: true };

/**
 * Drops `i`, OMP's note on why the model calls a tool. Sessions that never ask for it leave it in.
 *
 * @param tool - Tool being called.
 * @param params - Arguments from OMP.
 * @returns {unknown} The arguments without `i`, unless the tool declares it.
 */
function withoutIntent(tool: ToolDefinition, params: unknown): unknown {
  if (typeof params !== "object" || params === null || !("i" in params)) return params;
  if (Object.hasOwn(tool.input.properties, "i")) return params;
  const { i: _intent, ...args } = params;
  return args;
}

/**
 * Registers every tool on the OMP extension API.
 *
 * The schema reaches OMP through `pi.typebox.Type.Unsafe`: the host-injected
 * build validates the raw JSON Schema with its full validator and emits the
 * document verbatim, so `pattern` and `maxProperties` survive. A standalone
 * omptype schema would drop both.
 *
 * Every tool says `strict: false`. OMP's OpenAI strict mode makes each optional field required
 * and nullable, so the model fills them all with junk, and the core refuses even the `null`.
 *
 * A `snippet` goes out as `summary`. OMP reads it, though its extension types don't list it.
 *
 * @param pi - OMP extension API.
 * @param tools - Tools to register.
 * @param options - Optional load mode and renderers.
 * @throws {ToolDefinitionError} When two tools share a name.
 */
export function registerOmpTools(
  pi: ExtensionAPI,
  tools: readonly ToolDefinition[],
  options: OmpToolOptions = {},
): void {
  indexTools(tools);
  const { Type } = pi.typebox;

  for (const tool of tools) {
    const renderers = Object.hasOwn(options.renderers ?? {}, tool.name)
      ? options.renderers?.[tool.name]
      : undefined;

    pi.registerTool({
      name: tool.name,
      label: tool.title,
      description: tool.description,
      ...(tool.snippet === undefined ? {} : { summary: tool.snippet }),
      parameters: Type.Unsafe<Record<string, unknown>>(wireSchema(tool)),
      approval: APPROVAL[tool.effect],
      loadMode: options.loadMode,
      strict: false,
      ...KEEP_UNKNOWN_KEYS,
      async execute(_toolCallId, params, signal, onUpdate, ctx): Promise<AgentToolResult<unknown>> {
        const context = hostContext(signal, onUpdate, ctx);
        // Returned as is: OMP reads `isError` from the object (`explicitError`).
        return await invokeTool(tool, withoutIntent(tool, params), context).catch(throwWithCauses);
      },
      renderCall(args, renderOptions, theme): Component {
        if (renderers?.renderCall) return renderers.renderCall(args, renderOptions, theme);
        const summary = renderers?.describeCall ? sanitizeLine(renderers.describeCall(args)) : "";
        const line: Run[] = [...callIcon(renderOptions, theme), " ", accent(tool.title)];
        if (summary) line.push(": ", { text: summary, style: "muted" });
        return rows(theme, [line]);
      },
      renderResult(result, renderOptions, theme, args): Component {
        if (renderers?.renderResult)
          return renderers.renderResult(result, renderOptions, theme, args);
        if (renderOptions.isPartial)
          return rows(theme, [progressLine(tool, result, renderOptions, theme)]);
        const facts = result.isError ? [] : (renderers?.describeResult?.(result) ?? []);
        const status = [...statusLine(tool, result, theme), ...dimFacts(facts, theme)];
        return rows(theme, [status, ...answerLines(result, renderOptions.expanded)]);
      },
    });
  }
}

/** One piece of a row: plain text, or text with the theme color it's drawn in. */
type Run = string | { readonly text: string; readonly style: string };

/**
 * Rows OMP draws as they are, each line wrapped to the width it asks for.
 *
 * @param theme - Host theme.
 * @param lines - Lines of runs.
 * @returns {Component} Rows, wrapped once per width.
 */
function rows(theme: Theme, lines: readonly (readonly Run[])[]): Component {
  let drawn = { width: Number.NaN, rows: [] as readonly string[] };
  return {
    render(width) {
      if (drawn.width === width) return drawn.rows;
      const wrapped = lines.flatMap((line) =>
        wrapRuns(line.map(runOf), Math.max(1, width)).map((row) =>
          row.map((run) => paint(theme, run)).join(""),
        ),
      );
      drawn = { width, rows: wrapped };
      return drawn.rows;
    },
  };
}

/**
 * @param run - Plain text or a styled run.
 * @returns {{ text: string; style?: string }} The run as {@link wrapRuns} takes it.
 */
function runOf(run: Run): { readonly text: string; readonly style?: string } {
  return typeof run === "string" ? { text: run } : run;
}

/**
 * @param theme - Host theme.
 * @param run - Piece of a wrapped row.
 * @returns {string} The text in its color.
 */
function paint(theme: Theme, run: Readonly<{ text: string; style?: string }>): string {
  return run.style === undefined
    ? run.text
    : theme.fg(run.style as Parameters<Theme["fg"]>[0], run.text);
}

/**
 * @param text - Title or other value from the definition.
 * @returns {Run} It sanitized, in the accent color.
 */
function accent(text: unknown): Run {
  return { text: sanitizeLine(text), style: "accent" };
}

/**
 * Status line while the call runs: the spinner, the title and its last progress line.
 *
 * @param tool - Tool being called.
 * @param result - Partial result from `onUpdate`.
 * @param options - Render options from the host.
 * @param theme - Host theme.
 * @returns {Run[]} The line.
 */
function progressLine(
  tool: ToolDefinition,
  result: Readonly<{ content: readonly Readonly<{ type: string; text?: string }>[] }>,
  options: ToolRenderResultOptions,
  theme: Theme,
): Run[] {
  const message = sanitizeLine(
    result.content.findLast((block) => block.type === "text")?.text ?? "",
  );
  const line: Run[] = [...callIcon(options, theme), " ", accent(tool.title)];
  if (message) line.push(" ", { text: message, style: "dim" });
  return line;
}

/**
 * Status line of a finished call: the icon, the title and the approval badge.
 *
 * @param tool - Tool that was called.
 * @param result - Its result.
 * @param theme - Host theme.
 * @returns {Run[]} The line, without the facts.
 */
function statusLine(tool: ToolDefinition, result: OmpResultView, theme: Theme): Run[] {
  const icon = result.isError
    ? glyph(theme, "status.error", "error")
    : glyph(theme, "status.done", "success");
  const table = glyphs(theme);
  const tier = `${table.symbol("format.bracketLeft")}${APPROVAL[tool.effect]}${table.symbol("format.bracketRight")}`;
  return [icon, " ", accent(tool.title), " ", { text: tier, style: "accent" }];
}

/**
 * What the model got, shown to the person too. Collapsed, it counts what's cut.
 *
 * @param result - Text blocks of the result.
 * @param expanded - Whether the host shows the whole row.
 * @returns {Run[][]} The sanitized lines, or none for a result without text.
 */
function answerLines(
  result: Readonly<{ content: readonly Readonly<{ type: string; text?: string }>[] }>,
  expanded: boolean,
): Run[][] {
  const text = result.content
    .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
    .join("\n");
  const lines = sanitizeText(text).replaceAll("\t", "   ").trimEnd().split("\n");
  if (lines.join("") === "") return [];
  const shown = expanded ? lines : lines.slice(0, COLLAPSED_LINES);
  const body: Run[][] = shown.map((line) => [{ text: line, style: "toolOutput" }]);
  const hidden = lines.length - shown.length;
  if (hidden > 0) body.push([{ text: `… ${hidden} more lines`, style: "dim" }]);
  return body;
}

/**
 * The `describeResult` facts after the badge, sanitized and dimmed; empty ones drop out.
 *
 * @param facts - Facts as the renderer gave them.
 * @param theme - Host theme.
 * @returns {Run[]} The facts with a leading space, or nothing.
 */
function dimFacts(facts: readonly unknown[], theme: Theme): Run[] {
  const shown = facts.map(sanitizeLine).filter(Boolean);
  if (shown.length === 0) return [];
  return [" ", { text: shown.join(glyphs(theme).symbol("sep.dot")), style: "dim" }];
}

/**
 * @param theme - Host theme.
 * @returns {ThemeGlyphs} Where this OMP keeps the symbol table and spinner frames.
 */
function glyphs(theme: Theme): ThemeGlyphs {
  const host = theme as unknown as ThemeGlyphs & { readonly symbols?: ThemeGlyphs };
  return host.symbols ?? host;
}

/**
 * @param theme - Host theme.
 * @param key - Symbol key, as `status.done`.
 * @param style - Theme color to draw it in.
 * @returns {Run} The glyph in that color.
 */
function glyph(theme: Theme, key: string, style: string): Run {
  return { text: glyphs(theme).symbol(key), style };
}

/**
 * Status icon for a call: pending, spinning or done, drawn with the host theme.
 *
 * @param options - Render options from the host.
 * @param theme - Host theme.
 * @returns {Run[]} The icon.
 */
function callIcon(options: ToolRenderResultOptions, theme: Theme): Run[] {
  if (!options.isPartial) return [glyph(theme, "status.done", "success")];
  if (options.spinnerFrame === undefined) return [glyph(theme, "status.pending", "muted")];
  const { spinnerFrames } = glyphs(theme);
  const frame = spinnerFrames[options.spinnerFrame % spinnerFrames.length];
  return [frame ?? glyph(theme, "status.running", "accent")];
}

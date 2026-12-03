/** How a schema failure reads and travels, shared by the core, its causes and the dialogs. */

/**
 * The problem of one TypeBox failure, with the allowed values in place of its words for an enum.
 *
 * @param message - TypeBox's message.
 * @param params - TypeBox's parameters of the failure.
 * @returns {string} What is wrong, without the place.
 */
export function problemText(message: string, params: unknown): string {
  const allowed =
    typeof params === "object" && params !== null
      ? (params as { readonly allowedValues?: unknown }).allowedValues
      : undefined;
  return Array.isArray(allowed) ? `must be one of ${allowed.join(", ")}` : message;
}

/** One schema failure, with its place kept apart so a surface can name it in its own words. */
export interface InputIssue {
  /** The line as {@link ToolInputError.lines} has it. */
  readonly line: string;
  /** JSON pointer of the failing value, empty for the arguments as a whole. */
  readonly at: string;
  /** What is wrong there, without the place. */
  readonly problem: string;
  /** Required properties the value at `at` lacks, when that is the failure. */
  readonly missing?: readonly string[];
  /** The way out of the whole failure, not of one key. Say it in `line` too. */
  readonly hint?: string;
}

/** Thrown by {@link invokeTool} when the arguments fail the tool schema. */
export class ToolInputError extends Error {
  override name = "ToolInputError";
  /** One validation failure per line. Only these line breaks are the core's own. */
  readonly lines: readonly string[];
  /** The schema failures behind the lines, empty when the lines come from elsewhere. */
  readonly issues: readonly InputIssue[];
  /** The tool whose schema turned the input down, unset on a refusal an executor wrote itself. */
  readonly tool: string | undefined;

  /**
   * @param lines - One validation failure per line.
   * @param issues - The schema failures behind them, if any.
   * @param tool - Name of the tool whose schema failed, when the core validated.
   */
  constructor(lines: readonly string[], issues: readonly InputIssue[] = [], tool?: string) {
    super(lines.join("\n"));
    this.lines = lines;
    this.issues = issues;
    this.tool = tool;
  }
}

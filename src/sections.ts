/** Prompt sections in the tags Pi writes itself, so a model reads the same shape on OMP. */

import { ToolDefinitionError } from "./index.ts";

/** Pi's own rule. It checks a name on every prompt, too late to name the package behind it. */
const SECTION_NAME = /^[a-z][a-z0-9_-]*$/;

/**
 * Refuses a name Pi would choke on at the first prompt.
 *
 * @param name - Section name.
 * @throws {ToolDefinitionError} When it doesn't fit a tag, or is Pi's untagged `preamble`.
 */
export function checkSectionName(name: string): void {
  if (SECTION_NAME.test(name) && name !== "preamble") return;
  throw new ToolDefinitionError(
    `Prompt section name ${JSON.stringify(name)} must match ${SECTION_NAME} and can't be "preamble"`,
  );
}

/**
 * Section text whose own closing tag can't end the section early.
 *
 * @param name - Checked section name.
 * @param text - What the package built.
 * @returns {string | undefined} The text, or `undefined` when there's nothing to say.
 */
export function sectionText(name: string, text: string | undefined): string | undefined {
  if (text === undefined || text === "") return undefined;
  return text.replaceAll(new RegExp(`<(?=\\s*/\\s*${name}\\s*>)`, "giu"), "&lt;");
}

/**
 * @param name - Checked section name.
 * @param text - Text from {@link sectionText}.
 * @returns {string} The section as Pi prints it.
 */
export function tagSection(name: string, text: string): string {
  return `<${name}>\n${text}\n</${name}>`;
}

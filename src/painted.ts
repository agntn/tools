/** Reads text painted with ANSI colors into runs that each know their own color. */

import type { Run } from "./cells.ts";

/** A color sequence, its codes captured. */
/* oxlint-disable-next-line no-control-regex */
const COLOR_SEQUENCE = /\u001B\[([\d;:]*)m/;

/** One code of a sequence; an indexed or RGB color keeps its numbers. */
const CODES = /(?<=^|;)(?:[345]8;(?:5;\d*|2(?:;\d*){3})|[\d:]*)/g;

/** The code that ends bold, underline and the rest, by the one that starts them. */
const ENDS: Readonly<Record<number, number>> = {
  1: 22,
  2: 22,
  3: 23,
  4: 24,
  5: 25,
  6: 25,
  7: 27,
  8: 28,
  9: 29,
  21: 24,
  53: 55,
  58: 59,
};

/** A color or attribute still on, with the code that ends it. */
interface Open {
  readonly code: string;
  readonly end: number;
}

/**
 * @param code - Number a code starts with.
 * @returns {number | undefined} The code that ends it, or nothing when it starts nothing.
 */
function endOf(code: number): number | undefined {
  const color = code >= 90 ? code - 60 : code;
  if (color >= 30 && color <= 38) return 39;
  if (color >= 40 && color <= 48) return 49;
  return ENDS[code];
}

/**
 * Bold and dim share an end but can be on together; anything else replaces its own kind.
 *
 * @param open - What's on before the code.
 * @param code - One code of a color sequence.
 * @returns {Open[]} What's on after it.
 */
function applied(open: readonly Open[], code: string): readonly Open[] {
  const number = Number.parseInt(code || "0", 10);
  if (number === 0) return [];
  const end = endOf(number);
  if (end === undefined) return open.filter((other) => other.end !== number);
  const kept = open.filter((other) => (end === 22 ? other.code !== code : other.end !== end));
  return [...kept, { code, end }];
}

/**
 * Splits painted text into lines of runs. A color left open goes on into the next line.
 *
 * @param text - Text whose only escapes are color sequences.
 * @returns {Run[][]} The lines; `style` holds the codes that are on, as `1;31`.
 */
export function paintedLines(text: string): Run[][] {
  const lines: Run[][] = [];
  let line: Run[] = [];
  let open: readonly Open[] = [];
  for (const [index, part] of text.split(COLOR_SEQUENCE).entries()) {
    if (index % 2 === 1) {
      open = (part.match(CODES) ?? []).reduce(applied, open);
      continue;
    }
    const style = open.length > 0 ? open.map(({ code }) => code).join(";") : undefined;
    for (const [row, piece] of part.split(/\r?\n/).entries()) {
      if (row > 0) {
        lines.push(line);
        line = [];
      }
      if (piece) line.push({ text: piece, style });
    }
  }
  lines.push(line);
  return lines;
}

/**
 * @param run - Piece of a wrapped row.
 * @returns {string} Its text, colored and closed again.
 */
export function paintRun(run: Run): string {
  return run.style === undefined ? run.text : `\u001B[${run.style}m${run.text}\u001B[0m`;
}

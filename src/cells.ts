/** How many terminal cells a line takes, shared by the CLI progress line and OMP rows. */

/** Cuts text between the characters a terminal draws, so an emoji stays whole. */
let graphemes: Intl.Segmenter | undefined;

/** Code points a terminal draws two cells wide: emoji and the East Asian wide blocks. */
const WIDE =
  /^(?:\p{Extended_Pictographic}|[\u1100-\u115F\u231A\u231B\u2329\u232A\u2630-\u2637\u268A-\u268F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DFF\u4E00-\u9FFF\uA000-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u{16FE0}-\u{18DFF}\u{1AFF0}-\u{1B2FF}\u{1D15E}-\u{1D164}\u{1D1BB}-\u{1D1C0}\u{1D300}-\u{1D376}\u{1F000}-\u{1FAFF}\u{20000}-\u{3FFFD}])$/u;

/** Emoji a terminal draws two cells wide whatever their code points add up to, as `1️⃣`. */
let emoji: RegExp | undefined;

/** Marks that sit on the character before them and take no cell of their own. */
const ZERO_WIDTH = /^[\p{Mn}\p{Me}]$/u;

/**
 * @param point - One code point.
 * @returns {number} Cells it takes on a terminal.
 */
function pointCells(point: string): number {
  if (WIDE.test(point)) return 2;
  return ZERO_WIDTH.test(point) ? 0 : 1;
}

/**
 * @param grapheme - One grapheme.
 * @returns {number} Cells it takes on a terminal.
 */
function graphemeCells(grapheme: string): number {
  let size = 0;
  for (const point of grapheme.normalize("NFC")) size += pointCells(point);
  emoji ??= /^\p{RGI_Emoji}$/v;
  return Math.max(emoji.test(grapheme) ? 2 : 1, size);
}

/**
 * Counts no fewer cells than Node's ICU, since a short count wraps the line past the wipe.
 *
 * @param text - Line to fit.
 * @param room - Cells there are.
 * @returns {{ text: string; cells: number }} The graphemes that fit and the cells they take.
 */
export function fitLine(text: string, room: number): { text: string; cells: number } {
  let fitted = "";
  let used = 0;
  graphemes ??= new Intl.Segmenter();
  for (const { segment } of graphemes.segment(text)) {
    const size = graphemeCells(segment);
    if (used + size > room) break;
    fitted += segment;
    used += size;
  }
  return { text: fitted, cells: used };
}

/**
 * Cuts one line into rows no wider than `width` cells.
 *
 * @param text - Line without escapes or line breaks.
 * @param width - Cells per row.
 * @returns {string[]} The rows, at least one.
 */
export function wrapLine(text: string, width: number): string[] {
  const rows: string[] = [];
  let row = "";
  let used = 0;
  graphemes ??= new Intl.Segmenter();
  for (const { segment } of graphemes.segment(text)) {
    const size = graphemeCells(segment);
    if (row !== "" && used + size > width) {
      rows.push(row);
      row = "";
      used = 0;
    }
    row += segment;
    used += size;
  }
  rows.push(row);
  return rows;
}

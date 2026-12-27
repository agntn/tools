/** How many terminal cells a line takes, shared by the CLI progress line and OMP rows. */

/** Cuts text between the characters a terminal draws, so an emoji stays whole. */
let graphemes: Intl.Segmenter | undefined;

/** One cell per code unit, as long as the whole line qualifies. */
const PRINTABLE_ASCII = /^[ -~]+$/u;

/** Pictographs, `↗` and `⚙` included, which some terminals draw wide without being asked to. */
const PICTOGRAPH = /^[\p{Extended_Pictographic}\u{1F000}-\u{1FAFF}]$/u;

/** Code points every terminal draws two cells wide: emoji and the East Asian wide blocks. */
const WIDE =
  /^(?:\p{Emoji_Presentation}|[\u1100-\u115F\u231A\u231B\u2329\u232A\u2630-\u2637\u268A-\u268F\u2E80-\u303E\u3041-\u33FF\u3400-\u4DFF\u4E00-\u9FFF\uA000-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u{16FE0}-\u{18DFF}\u{1AFF0}-\u{1B2FF}\u{1D15E}-\u{1D164}\u{1D1BB}-\u{1D1C0}\u{1D300}-\u{1D376}\u{1F200}-\u{1F265}\u{20000}-\u{3FFFD}])$/u;

/** Emoji a terminal draws two cells wide whatever their code points add up to, as `1️⃣`. */
let emoji: RegExp | undefined;

/** One emoji to OMP: a flag, a skin tone on a hand, a selector, a joined family or a keycap. */
const CLUSTER =
  /^(?:\p{Regional_Indicator}{2}|\u{1F3F4}[\u{E0020}-\u{E007F}]|\p{Emoji_Modifier_Base}\p{Emoji_Modifier}|\p{Extended_Pictographic}\p{Mn}*\uFE0F|(?![©®])\p{Extended_Pictographic}.*\u200D)|\u20E3/u;

/** Where a skin tone has nothing to color, so OMP counts it as a character of its own. */
const STRAY_TONE = /(?<!\p{Emoji_Modifier_Base})(?=\p{Emoji_Modifier})/u;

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
 * @returns {number} The most cells a terminal gives it.
 */
function mostCells(grapheme: string): number {
  let size = 0;
  for (const point of grapheme.normalize("NFC"))
    size += PICTOGRAPH.test(point) ? 2 : pointCells(point);
  emoji ??= /^\p{RGI_Emoji}$/v;
  return Math.max(emoji.test(grapheme) ? 2 : 1, size);
}

/**
 * Counts like OMP, which cuts a wider row without a word.
 *
 * @param grapheme - One grapheme.
 * @returns {number} Cells OMP gives it, at least one.
 */
function hostCells(grapheme: string): number {
  if (grapheme.length === 1 && grapheme <= "~") return 1;
  let size = 0;
  for (const part of grapheme.normalize("NFC").split(STRAY_TONE)) {
    if (CLUSTER.test(part)) size += 2;
    else for (const point of part) size += pointCells(point);
  }
  return Math.max(1, size);
}

/**
 * Counts no fewer cells than Node's ICU, since a short count wraps the line past the wipe.
 *
 * @param text - Line to fit.
 * @param room - Cells there are.
 * @returns {{ text: string; cells: number }} The graphemes that fit and the cells they take.
 */
export function fitLine(text: string, room: number): { text: string; cells: number } {
  if (text.length === 0 || room <= 0) return { text: "", cells: 0 };
  if (Number.isInteger(room) && PRINTABLE_ASCII.test(text)) {
    const cells = Math.min(text.length, room);
    return { text: text.slice(0, cells), cells };
  }
  let fitted = "";
  let used = 0;
  graphemes ??= new Intl.Segmenter();
  for (const { segment } of graphemes.segment(text)) {
    const size = mostCells(segment);
    if (used + size > room) break;
    fitted += segment;
    used += size;
  }
  return { text: fitted, cells: used };
}

/** A piece of one line in one style; `style` is opaque here. */
export interface Run {
  readonly text: string;
  readonly style?: string;
}

/**
 * @param runs - Line without escapes or line breaks.
 * @yields {Run} One grapheme at a time, whole, in the style it starts in.
 */
function* graphemeRuns(runs: readonly Run[]): Generator<Run> {
  graphemes ??= new Intl.Segmenter();
  let at = 0;
  let end = runs[0]?.text.length ?? 0;
  for (const { segment, index } of graphemes.segment(runs.map(({ text }) => text).join(""))) {
    while (index >= end) end += runs[++at]?.text.length ?? 0;
    yield { text: segment, style: runs[at]?.style };
  }
}

/**
 * Cuts one line of runs into rows no wider than `width` cells, each piece keeping its style.
 * A character wider than the whole row becomes `…`.
 *
 * @param runs - Line without escapes or line breaks.
 * @param width - Cells per row.
 * @returns {Run[][]} The rows, at least one.
 */
export function wrapRuns(runs: readonly Run[], width: number): Run[][] {
  const run = runs[0];
  if (
    runs.length !== 1 ||
    !run ||
    width < 1 ||
    !Number.isInteger(width) ||
    !PRINTABLE_ASCII.test(run.text)
  )
    return wrapGraphemes(runs, width);
  const rows: Run[][] = [];
  for (let at = 0; at < run.text.length; at += width)
    rows.push([{ text: run.text.slice(at, at + width), style: run.style }]);
  return rows;
}

/**
 * @param runs - Styles can change inside a grapheme.
 * @param width - Cells per row.
 * @returns {Run[][]} Rows of whole graphemes.
 */
function wrapGraphemes(runs: readonly Run[], width: number): Run[][] {
  const rows: Run[][] = [];
  let row: Run[] = [];
  let used = 0;
  for (const { text, style } of graphemeRuns(runs)) {
    const { segment, size } = fitted(text, width);
    if (used > 0 && used + size > width) {
      rows.push(row);
      row = [];
      used = 0;
    }
    const last = row.at(-1);
    if (last?.style === style && last !== undefined)
      row[row.length - 1] = { text: last.text + segment, style };
    else row.push({ text: segment, style });
    used += size;
  }
  rows.push(row);
  return rows;
}

/**
 * @param grapheme - One grapheme.
 * @param width - Cells per row.
 * @returns {{ segment: string; size: number }} It, or `…` when it's wider than the row.
 */
function fitted(grapheme: string, width: number): { segment: string; size: number } {
  const size = hostCells(grapheme);
  return size > width ? { segment: "…", size: 1 } : { segment: grapheme, size };
}

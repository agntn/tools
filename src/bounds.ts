/** Use the same signs in help and in a refusal. */
const BOUND_SIGNS = [
  ["minimum", ">="],
  ["exclusiveMinimum", ">"],
  ["maximum", "<="],
  ["exclusiveMaximum", "<"],
] as const;

/**
 * A bound on one branch of a union says nothing about the others.
 *
 * @param schema - The numeric field itself, never a guess at a branch.
 * @returns {string} Its bounds in parentheses, empty without any.
 */
export function numberBounds(schema: Readonly<Record<string, unknown>>): string {
  const bounds = BOUND_SIGNS.flatMap(([key, sign]) => {
    const bound = schema[key];
    return typeof bound === "number" ? [`${sign} ${bound}`] : [];
  });
  return bounds.length === 0 ? "" : `(${bounds.join(", ")})`;
}

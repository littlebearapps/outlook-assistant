/**
 * Null arguments (#494). Some clients send null for each optional argument
 * they don't use, so the dispatcher drops them before anything reads the
 * arguments. A list is cleared with `[]`, never with null.
 */

const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * A copy without null fields, at any depth. An object that held only nulls
 * goes too. A null item in a list stays, for validation to refuse: dropping
 * it would act on a shorter list than the one given.
 * @param {*} value
 * @returns {*}
 */
function withoutNulls(value) {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (!isObject(value)) return value;
  const kept = [];
  for (const [name, field] of Object.entries(value)) {
    if (field === null) continue;
    const clean = withoutNulls(field);
    const emptied =
      isObject(field) &&
      Object.keys(field).length > 0 &&
      Object.keys(clean).length === 0;
    if (!emptied) kept.push([name, clean]);
  }
  return Object.fromEntries(kept);
}

module.exports = { withoutNulls };

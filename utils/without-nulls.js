/**
 * Null arguments (#494). Some clients send null for each optional argument
 * they don't use, so the dispatcher drops them before anything reads the
 * arguments. A list is cleared with `[]`, never with null.
 */

const isObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Parameters that take an object, or whose list items can be objects (#545). */
function objectFields(schema, items = false) {
  const properties = schema?.properties ?? {};
  return Object.keys(properties).filter((name) => {
    const field = items ? properties[name].items : properties[name];
    return (field?.oneOf || [field]).some((s) => s?.type === 'object');
  });
}

/**
 * Drop null fields at any depth. Only an object parameter can disappear
 * when emptied: keep an object passed for a flag or text for validation
 * (#545). A list keeps every item, even a null one, for the same reason.
 */
function withoutNulls(value, objects = []) {
  if (Array.isArray(value)) return value.map((item) => withoutNulls(item));
  if (!isObject(value)) return value;
  const kept = [];
  for (const [name, field] of Object.entries(value)) {
    if (field === null) continue;
    const rest = withoutNulls(field);
    const emptied =
      isObject(field) &&
      objects.includes(name) &&
      Object.keys(field).length > 0 &&
      Object.keys(rest).length === 0;
    if (!emptied) kept.push([name, rest]);
  }
  return Object.fromEntries(kept);
}

module.exports = { objectFields, withoutNulls };

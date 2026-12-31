/**
 * MCP boundary schema coercion + validation.
 *
 * Some MCP clients deliver array/boolean/number params as strings (the
 * JSON-RPC marshalling differs across clients). Handlers were written
 * assuming JS-typed values, so these arrive broken — arrays iterate
 * character-by-character, `=== true` fails on `'true'`, etc.
 *
 * This module walks each tool's `inputSchema.properties` once at the
 * MCP entry point and coerces incoming values into the declared types.
 * It also enforces `additionalProperties: false`, top-level enum
 * constraints, and `required`. Anything that fails coercion or
 * validation gets surfaced as an MCP error response before the
 * handler is invoked. What is left (nested values, ranges, formats) is
 * checked afterwards by `utils/validate-args.js` (#288).
 *
 * Tracks GH #160 (param-shape mismatches) and #162 (unknown-action
 * fallthrough — enums caught here instead of in switch defaults).
 */
const { clipWithMark } = require('./clip-text');

class CoercionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CoercionError';
  }
}

/** At most this many values, each at most this long, are echoed back. */
const HINT_VALUES = 3;
const HINT_VALUE_CHARS = 40;

/**
 * What to pass instead of an array for a comma-separated string parameter,
 * built from the caller's own values (#376): an email-address example read
 * oddly for subject keywords. Capped, and no joined example when a value
 * holds a comma, since that value would be split there.
 * @param {Array} values - The array the caller passed
 * @returns {string} e.g. `"invoice,receipt" instead of ["invoice","receipt"]`
 */
function commaStringHint(values) {
  if (!values.every((v) => typeof v === 'string')) {
    return 'a comma-separated string instead of an array';
  }
  const clip = (v) => clipWithMark(v, HINT_VALUE_CHARS, '…');
  const shown = values.slice(0, HINT_VALUES).map(clip);
  const more = values.length > HINT_VALUES ? ',…' : '';
  const given = `[${shown.map((v) => JSON.stringify(v)).join(',')}${more}]`;
  if (values.some((v) => v.includes(','))) {
    return `one comma-separated string; a value that contains a comma would be split there, so leave that comma out (got ${given})`;
  }
  return `"${shown.join(',')}${more}" instead of ${given}`;
}

/** The object in a JSON object sent as text, or undefined. */
function parseJsonObject(value) {
  if (typeof value !== 'string' || !value.trim().startsWith('{')) {
    return undefined;
  }
  try {
    return JSON.parse(value);
  } catch (_e) {
    return undefined;
  }
}

/**
 * Coerce a value that may take one of several types (`oneOf`), as the branch
 * its own type names. Text stays text unless it is a JSON object and a
 * branch takes one; a value no branch takes is left to the validator.
 */
function coerceUnion(value, branches, path) {
  const branchFor = (v) => branches.find((s) => s.type === describeType(v));
  const object = branches.some((s) => s.type === 'object')
    ? parseJsonObject(value)
    : undefined;
  if (object) return coerceValue(object, branchFor(object), path);
  if (typeof value === 'string') return value;
  const branch =
    branchFor(value) ||
    (typeof value === 'number' && branches.find((s) => s.type === 'string'));
  return branch ? coerceValue(value, branch, path) : value;
}

/**
 * Whether a field takes free text, blank included: no fixed choices, no
 * `minLength`. scripts/sync-risk-map.js lists these for the plugin's hook.
 */
function takesFreeText(schema) {
  return (schema.oneOf || [schema]).some(
    (s) => s.type === 'string' && !s.enum && !s.minLength
  );
}

/**
 * Coerce one named field. `false` or 0 for free text is a client's filler for
 * "nothing" (`comment: 0`), never those words, so it becomes null, which the
 * dispatcher drops (#494). A field with fixed choices still refuses it, and
 * so does one that can't be blank (`minLength`).
 */
function coerceField(value, schema, path, tool) {
  return (value === false || value === 0) && takesFreeText(schema)
    ? null
    : coerceValue(value, schema, path, tool);
}

// Only comma-separated strings need the #168 check. A search's `to` is
// a single filter, even though a send's `to` is an address list (#545).
const ADDRESS_OR_ID_LISTS = new Set([
  'to',
  'cc',
  'bcc',
  'emailIds',
  'tipTypes',
  'fromAddresses',
  'sentToAddresses',
  'forwardTo',
  'redirectTo',
  'exceptFromAddresses',
]);
const TEXT_LISTS = new Set([
  'containsSubject',
  'bodyContains',
  'bodyOrSubjectContains',
  'senderContains',
  'recipientContains',
  'assignCategories',
  'exceptSubjectContains',
  'exceptSenderContains',
  'exceptBodyContains',
]);

function isCommaList(path, tool) {
  if (tool === 'search-emails' && path === 'to') return false;
  return ADDRESS_OR_ID_LISTS.has(path) || TEXT_LISTS.has(path);
}

/** For keywords, [2026] can be the word itself. Only flag lists with text. */
function encodedList(value, path, tool) {
  if (typeof value !== 'string' || !isCommaList(path, tool)) return null;
  const text = value.trim();
  if (!text.startsWith('[') || !text.endsWith(']')) return null;
  try {
    const list = JSON.parse(text);
    if (
      TEXT_LISTS.has(path) &&
      !list.some((item) => typeof item === 'string')
    ) {
      return null;
    }
    return list;
  } catch (_e) {
    return null;
  }
}

/** A list item in the case its enum uses: `Monday` for `monday`. */
function matchEnumCase(value, schema) {
  if (typeof value !== 'string' || !Array.isArray(schema.enum)) return value;
  const lower = value.toLowerCase();
  return (
    schema.enum.find(
      (v) => typeof v === 'string' && v.toLowerCase() === lower
    ) ?? value
  );
}

/**
 * Coerce a single value against a JSON schema fragment. Mutates nothing.
 * Throws CoercionError on type mismatch that can't be resolved.
 */
function coerceValue(value, schema, path, tool) {
  if (value === undefined || value === null) return value;
  if (!schema) return value;
  if (Array.isArray(schema.oneOf)) {
    return coerceUnion(value, schema.oneOf, path);
  }
  if (!schema.type) return value;

  const type = schema.type;

  if (type === 'array') {
    let arr = value;
    if (typeof arr === 'string') {
      try {
        arr = JSON.parse(arr);
      } catch (_e) {
        throw new CoercionError(
          `${path}: expected array, got non-JSON string "${truncate(value)}"`
        );
      }
    }
    if (!Array.isArray(arr)) {
      throw new CoercionError(
        `${path}: expected array, got ${describeType(arr)}`
      );
    }
    if (schema.items) {
      return arr.map((item, i) =>
        matchEnumCase(
          coerceValue(item, schema.items, `${path}[${i}]`),
          schema.items
        )
      );
    }
    return arr;
  }

  if (type === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (value === 'true' || value === 1 || value === '1') return true;
    if (value === 'false' || value === 0 || value === '0') return false;
    throw new CoercionError(
      `${path}: expected boolean, got ${describeType(value)} (${truncate(JSON.stringify(value))})`
    );
  }

  if (type === 'integer') {
    if (typeof value === 'number' && Number.isInteger(value)) return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const n = Number(value);
      if (Number.isInteger(n)) return n;
    }
    throw new CoercionError(
      `${path}: expected integer, got ${describeType(value)} (${truncate(JSON.stringify(value))})`
    );
  }

  if (type === 'number') {
    if (typeof value === 'number') return value;
    if (typeof value === 'string' && value.trim() !== '') {
      const n = Number(value);
      if (!Number.isNaN(n)) return n;
    }
    throw new CoercionError(
      `${path}: expected number, got ${describeType(value)} (${truncate(JSON.stringify(value))})`
    );
  }

  if (type === 'object') {
    value = parseJsonObject(value) ?? value;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new CoercionError(
        `${path}: expected object, got ${describeType(value)}`
      );
    }
    if (!schema.properties) return value;
    const result = { ...value };
    for (const [key, propSchema] of Object.entries(schema.properties)) {
      if (key in value) {
        result[key] = coerceField(value[key], propSchema, `${path}.${key}`);
      }
    }
    return result;
  }

  if (type === 'string') {
    if (Array.isArray(value)) {
      if (!isCommaList(path, tool)) {
        throw new CoercionError(`${path}: expected string, got array`);
      }
      throw new CoercionError(
        `${path}: expected comma-separated string, got array — pass ${commaStringHint(value)}`
      );
    }
    const parsed = encodedList(value, path, tool);
    if (parsed) {
      throw new CoercionError(
        `${path}: expected comma-separated string, got JSON-encoded array — pass ${commaStringHint(parsed)}`
      );
    }
    // A number is that text: a folder named 2026, a search for it. A boolean
    // and 0 are left for the validator, which refuses them in a list.
    if (typeof value === 'number' && value !== 0) return String(value);
    return value;
  }

  // unknown type: pass through
  return value;
}

/**
 * Coerce + validate args against a tool's inputSchema. Returns
 *   { args: <coerced> } on success, or
 *   { error: '<message>' } on failure.
 *
 * Validates (in this order, all errors collected):
 *   1. additionalProperties: false (rejects unknown params)
 *   2. type coercion for each declared property (string→array/boolean/number)
 *   3. required (rejects missing required params)
 *   4. enum on top-level properties (rejects out-of-enum values)
 */
function coerceArgsAgainstSchema(args, inputSchema, tool) {
  if (!inputSchema || !inputSchema.properties) return { args: args || {} };
  const safeArgs = args || {};
  const errors = [];

  // 1. additionalProperties: false
  if (inputSchema.additionalProperties === false) {
    const known = new Set(Object.keys(inputSchema.properties));
    const unknown = Object.keys(safeArgs).filter((k) => !known.has(k));
    if (unknown.length > 0) {
      const validList = [...known].sort().join(', ');
      errors.push(
        `Unknown parameter${unknown.length > 1 ? 's' : ''}: ${unknown
          .slice(0, 5)
          .map((k) => `'${truncate(k, 40)}'`)
          .join(
            ', '
          )}${unknown.length > 5 ? ` and ${unknown.length - 5} more` : ''}. Valid parameters: ${validList}.`
      );
    }
  }

  // 2. coerce each known property
  const coerced = { ...safeArgs };
  for (const [key, propSchema] of Object.entries(inputSchema.properties)) {
    if (!(key in safeArgs)) continue;
    try {
      coerced[key] = coerceField(safeArgs[key], propSchema, key, tool);
    } catch (e) {
      if (e instanceof CoercionError) {
        errors.push(e.message);
      } else {
        throw e;
      }
    }
  }

  // 3. required
  if (Array.isArray(inputSchema.required)) {
    for (const key of inputSchema.required) {
      if (
        !(key in safeArgs) ||
        safeArgs[key] === undefined ||
        safeArgs[key] === null ||
        safeArgs[key] === ''
      ) {
        errors.push(`Required parameter '${key}' is missing.`);
      }
    }
  }

  // 4. top-level enum constraints
  for (const [key, propSchema] of Object.entries(inputSchema.properties)) {
    if (!(key in coerced)) continue;
    if (!Array.isArray(propSchema.enum)) continue;
    const v = coerced[key];
    if (v === undefined || v === null) continue;
    if (!propSchema.enum.includes(v)) {
      errors.push(
        `Parameter '${key}': value '${truncate(v, 40)}' not in allowed values [${propSchema.enum
          .map((x) => `'${x}'`)
          .join(', ')}].`
      );
    }
  }

  if (errors.length > 0) {
    return { error: errors.join('\n') };
  }
  return { args: coerced };
}

function describeType(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function truncate(s, n = 60) {
  return clipWithMark(String(s), n, '…');
}

module.exports = {
  coerceArgsAgainstSchema,
  coerceValue,
  CoercionError,
  describeType,
  encodedList,
  takesFreeText,
  truncate,
};

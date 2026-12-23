/**
 * Checks tool arguments against the tool's published inputSchema with Ajv
 * (#288): nested objects and lists, unknown nested fields, ranges and
 * formats. Runs after `coerceArgsAgainstSchema`, which turns what clients
 * send as text into the declared types and reports top-level problems.
 *
 * Each problem is one line that names the field (`attendees[1].email`) and
 * says what it takes. A value is shown only when short, and an object or a
 * list never is.
 */
const { Ajv } = require('ajv');
const { parseIsoInstant } = require('./datetime');
const { describeType, truncate } = require('./schema-coerce');

/** At most this many problems are listed. */
const MAX_PROBLEMS = 5;

/** The `format` names used in published schemas: check and description. */
const FORMATS = {
  // More lenient than RFC 3339: seconds are optional, as they always were.
  // Empty text means "not given" to the handlers.
  'date-time': {
    validate: (v) => v.trim() === '' || !Number.isNaN(parseIsoInstant(v)),
    text: 'an ISO 8601 date-time with `Z` or a ±hh:mm offset, e.g. "2026-01-01T09:00:00Z"',
  },
};

// The SDK loads this same Ajv, so it adds nothing to start-up. The keywords the
// schemas use mean the same in draft-07 as in 2020-12, and test/schemas.test.js
// checks every schema against the 2020-12 meta-schema, so none is loaded here.
const ajv = new Ajv({
  strict: false,
  allErrors: true,
  verbose: true,
  meta: false,
  validateSchema: false,
  logger: false,
  formats: Object.fromEntries(
    Object.entries(FORMATS).map(([name, f]) => [name, f.validate])
  ),
});

/** The compiled check for a schema, built on the tool's first call. */
const compiled = new WeakMap();
function validatorFor(schema) {
  if (!compiled.has(schema)) compiled.set(schema, ajv.compile(schema));
  return compiled.get(schema);
}

/** Ajv's `/attendees/1/email` as `attendees[1].email`. */
function fieldName(instancePath) {
  return instancePath
    .split('/')
    .slice(1)
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
    .map((s, i) => (/^\d+$/.test(s) ? `[${s}]` : `${i ? '.' : ''}${s}`))
    .join('');
}

const quote = (v) => `'${truncate(v, 40)}'`;

/** What a union branch takes: its type, or an object's field names. */
function describeBranch(schema) {
  return schema.type === 'object' && schema.properties
    ? `{${Object.keys(schema.properties).join(', ')}}`
    : schema.type;
}

/**
 * For a value that fits no `oneOf` branch, Ajv lists every branch's
 * complaints. Keep only those of the branch the value was meant for (same
 * type), or, when there is none, only the union's own. One pass, because a long
 * list can hold thousands of bad items.
 */
function withoutOtherBranches(errors) {
  // schema path -> value path -> index of the branch the value was meant for
  const unions = new Map();
  for (const { keyword, schemaPath, instancePath, schema, data } of errors) {
    if (keyword !== 'oneOf') continue;
    if (!unions.has(schemaPath)) unions.set(schemaPath, new Map());
    const branch = schema.findIndex((s) => s.type === describeType(data));
    unions.get(schemaPath).set(instancePath, branch);
  }
  return errors.filter((e) => {
    for (const [schemaPath, branches] of unions) {
      if (e.schemaPath === schemaPath) {
        if (branches.get(e.instancePath) !== -1) return false;
      } else if (e.schemaPath.startsWith(`${schemaPath}/`)) {
        const branch = branchAt(branches, e.instancePath);
        if (
          branch !== undefined &&
          !e.schemaPath.startsWith(`${schemaPath}/${branch}/`)
        ) {
          return false;
        }
      }
    }
    return true;
  });
}

/** The branch recorded for a value or for whatever holds it. */
function branchAt(branches, instancePath) {
  let path = instancePath;
  while (!branches.has(path) && path !== '') {
    path = path.slice(0, path.lastIndexOf('/'));
  }
  return branches.get(path);
}

/** One Ajv error as a line for the caller. */
function describeProblem({ keyword, instancePath, params, schema, data }) {
  const field = fieldName(instancePath);
  switch (keyword) {
    case 'type':
      return `${field}: expected ${schema}, got ${describeType(data)}.`;
    case 'oneOf':
      return `${field}: expected ${schema.map(describeBranch).join(' or ')}, got ${describeType(data)}.`;
    case 'required':
      // At the top level, worded as schema-coerce does.
      return field
        ? `${field}.${params.missingProperty} is missing.`
        : `Required parameter '${params.missingProperty}' is missing.`;
    case 'enum':
      return `${field}: ${quote(data)} is not one of ${schema.map((v) => `'${v}'`).join(', ')}.`;
    case 'minimum':
      return `${field}: must be at least ${schema} (got ${data}).`;
    case 'maximum':
      return `${field}: must be at most ${schema} (got ${data}).`;
    case 'minLength':
      return `${field}: can't be blank. Give a value, or leave it out.`;
    case 'maxLength':
      return `${field}: must be at most ${schema} characters (got ${data.length}).`;
    case 'format':
      return `${field}: expected ${FORMATS[schema].text} (got ${quote(data)}).`;
    default:
      return `${field}: the value isn't allowed (${keyword}).`;
  }
}

/** The line for unknown fields in one nested object. */
function describeUnknownFields(field, errors) {
  const names = errors.map((e) => quote(e.params.additionalProperty));
  const shown = names.slice(0, 3).join(', ');
  const more = names.length > 3 ? ` and ${names.length - 3} more` : '';
  const known = Object.keys(errors[0].parentSchema.properties).join(', ');
  return `${field}: unknown field${names.length > 1 ? 's' : ''} ${shown}${more}. It takes: ${known}.`;
}

/**
 * The problems as lines, the first MAX_PROBLEMS of them.
 * @param {string[]} problems
 * @returns {string[]}
 */
function capProblems(problems) {
  return problems.length > MAX_PROBLEMS
    ? [
        ...problems.slice(0, MAX_PROBLEMS),
        `…and ${problems.length - MAX_PROBLEMS} more.`,
      ]
    : problems;
}

/**
 * Check coerced arguments, null fields dropped, against a published schema.
 * @param {object} args
 * @param {object} inputSchema
 * @returns {string[]} one line per problem; empty when the arguments fit
 */
function schemaProblems(args, inputSchema) {
  const validate = validatorFor(inputSchema);
  if (validate(args)) return [];
  const problems = [];
  const unknown = new Map();
  for (const error of withoutOtherBranches(validate.errors)) {
    if (error.keyword === 'additionalProperties') {
      const field = fieldName(error.instancePath);
      if (!unknown.has(field)) unknown.set(field, []);
      unknown.get(field).push(error);
    } else {
      problems.push(describeProblem(error));
    }
  }
  for (const [field, errors] of unknown) {
    problems.push(describeUnknownFields(field, errors));
  }
  return problems;
}

module.exports = { schemaProblems, capProblems };

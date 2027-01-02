/**
 * What a tool's text says must match its schema (#243): a model picks its
 * arguments from the text, and `attachments` once named a parameter that the
 * same tool refused.
 *
 * Checked in each tool's description and each parameter's description:
 * - names in backticks, and camelCase words, are parameters or values of the
 *   tool, or of a tool named in the same sentence;
 * - `name: value` and action=`x` are values that parameter takes;
 * - "There is no `x` action" is true;
 * - every action and export target is mentioned.
 */
const { TOOLS } = require('../tools');
const { coerceArgsAgainstSchema } = require('../utils/schema-coerce');

/**
 * Names that aren't parameters: fields in a result or in Microsoft Graph, and
 * the Graph calls behind a tool. Add one only if the text can't be read as
 * offering it as a parameter.
 */
const NOT_PARAMETERS = {
  'list-events': ['id'],
  'create-event': ['id', 'webLink'],
  'search-emails': [
    'inbox',
    'updated',
    'deleted',
    'droppedFilters',
    'raw-kql-translated',
    'Prefer',
  ],
  'update-email': ['isRead'],
  attachments: ['contentType', 'isInline'],
  // The values `tipTypes` takes, as comma-separated text.
  'get-mail-tips': [
    'automaticReplies',
    'mailboxFullStatus',
    'customMailTip',
    'externalMemberCount',
    'totalMemberCount',
    'maxMessageSize',
    'deliveryRestriction',
    'moderationStatus',
    'recipientScope',
    'recipientSuggestions',
  ],
  'manage-rules': ['archive'],
  'manage-contact': ['givenName', 'surname'],
  'access-shared-mailbox': ['inbox', 'Archiv'],
  'find-meeting-rooms': ['places', 'findRooms'],
};

/** An action the text says the tool doesn't have. */
const DENIED = /There is no `([\w-]+)` action/g;

const byName = new Map(TOOLS.map((tool) => [tool.name, tool]));

/** Every parameter of a tool, nested ones too, as [name, schema]. */
function parameters(schema) {
  const own = Object.entries(schema.properties ?? {});
  const inside = [
    ...own.map(([, property]) => property),
    ...(schema.oneOf ?? []),
    ...(schema.items ? [schema.items] : []),
  ];
  return [...own, ...inside.flatMap(parameters)];
}

const paramsOf = (tool) => new Map(parameters(tool.inputSchema));

/** The parameter names of a tool and the values its enums list. */
const vocabulary = (tool) =>
  new Set(
    parameters(tool.inputSchema).flatMap(([name, schema]) => [
      name,
      ...(schema.enum ?? []),
      ...(schema.items?.enum ?? []),
    ])
  );

/** The tool's description and its parameters', labelled. */
const textsOf = (tool) => [
  ['description', tool.description],
  ...parameters(tool.inputSchema)
    .filter(([, schema]) => schema.description)
    .map(([name, schema]) => [name, schema.description]),
];

const sentences = (text) => text.replace(DENIED, '').split(/(?<=[.;])\s+/);
const toolsIn = (text) =>
  TOOLS.filter(({ name }) =>
    new RegExp(`(?<![\\w-])${name}(?![\\w-])`).test(text)
  );

/** Whether the parameter takes the value, as the server reads it. */
function takes(schema, value) {
  const inputSchema = { type: 'object', properties: { value: schema } };
  return !coerceArgsAgainstSchema({ value }, inputSchema).error;
}

/** Names the sentence uses that neither tool nor the tools it names have. */
function unknownNames(tool, sentence) {
  const known = new Set([
    ...byName.keys(),
    ...(NOT_PARAMETERS[tool.name] ?? []),
    ...[tool, ...toolsIn(sentence)].flatMap((t) => [...vocabulary(t)]),
  ]);
  const quoted = [...sentence.matchAll(/`([^`]+)`/g)].map(([, code]) => code);
  const names = quoted
    .map((code) => /^([a-z][\w-]*)(?:$|[:=]\s*\S)/i.exec(code)?.[1])
    .filter((name) => name && !/^[A-Z_\d]+$/.test(name));
  const camelCase =
    sentence.replace(/`[^`]+`/g, ' ').match(/(?<![\w./@-])[a-z]+[A-Z]\w*/g) ??
    [];
  return [...names, ...camelCase].filter((name) => !known.has(name));
}

/**
 * `name=value` anywhere and `name: value` in backticks, where neither the tool
 * nor a tool named in the same sentence takes the value.
 */
function wrongValues(tool, sentence) {
  const value = '("[^"]*"|[\\w-]+(?:\\/[\\w-]+)*)';
  const found = [
    ...sentence
      .replace(/`/g, '')
      .matchAll(new RegExp(`(?<![\\w.])(\\w+)=${value}`, 'g')),
    ...sentence.matchAll(new RegExp(`\`(\\w+): ${value}\``, 'g')),
  ];
  const tools = [tool, ...toolsIn(sentence)].map(paramsOf);
  return found.flatMap(([, name, raw]) => {
    const schemas = tools.map((params) => params.get(name)).filter(Boolean);
    if (schemas.length === 0) return [];
    const values = raw.startsWith('"') ? [raw.slice(1, -1)] : raw.split('/');
    return values
      .filter((v) => !schemas.some((schema) => takes(schema, v)))
      .map((v) => `${name}=${v}`);
  });
}

describe.each(TOOLS.map((tool) => [tool.name, tool]))('%s', (_name, tool) => {
  test('names only parameters and values that exist', () => {
    const problems = textsOf(tool).flatMap(([where, text]) =>
      sentences(text).flatMap((sentence) =>
        [...unknownNames(tool, sentence), ...wrongValues(tool, sentence)].map(
          (problem) => `${where}: ${problem}`
        )
      )
    );
    expect(problems).toEqual([]);
  });

  test('mentions every action or target, and denies only missing ones', () => {
    const { action, target } = tool.inputSchema.properties;
    const values = (action ?? target)?.enum ?? [];
    const missing = values.filter(
      (value) =>
        !new RegExp(`(?<![\\w-])${value}(?![\\w-])`).test(tool.description)
    );
    expect(missing).toEqual([]);

    const denied = [...tool.description.matchAll(DENIED)].map(
      ([, name]) => name
    );
    expect(values.filter((value) => denied.includes(value))).toEqual([]);
  });

  test('offers an array only where a parameter takes text or a list', () => {
    const offers = /string or (an )?array/i.test(tool.description);
    const either = parameters(tool.inputSchema).some(([, { oneOf = [] }]) =>
      ['string', 'array'].every((type) => oneOf.some((s) => s.type === type))
    );
    expect(offers && !either).toBe(false);
  });
});

describe('claims the checks above cannot see', () => {
  const text = (name) => byName.get(name).description;

  test('draft reports the outcome of attempted reply cleanup', () => {
    expect(text('draft')).toMatch(/tries to delete.*reports/i);
  });

  test('export names the exceptions for separate attachment copies', () => {
    expect(text('export')).toMatch(/includeAttachments.*false.*eml.*mbox/i);
  });

  test('create-event promises no online meeting: it never makes one', () => {
    expect(text('create-event')).not.toMatch(/online.meeting/i);
  });

  test('manage-event says accept is missing, not that Graph is at fault', () => {
    expect(text('manage-event')).toMatch(/There is no `accept` action/);
    expect(text('manage-event')).not.toMatch(/unreliable|accept verb/i);
  });

  test('manage-rules counts its conditions and actions, and names delete', () => {
    const forRules = Object.entries(
      byName.get('manage-rules').inputSchema.properties
    )
      .filter(([, { description }]) =>
        /action=create\/update/.test(description)
      )
      .map(([name]) => name)
      .filter((name) => !name.startsWith('except'));
    const actions = forRules.filter((name) =>
      /^(moveTo|copyTo|mark|forward|redirect|assign|stop|delete)/.test(name)
    );
    expect(text('manage-rules')).toContain(
      `condition params (${forRules.length - actions.length},`
    );
    expect(text('manage-rules')).toContain(`action params (${actions.length},`);
    expect(text('manage-rules')).toMatch(/markAsRead, deleteMessage\)/);
  });
});

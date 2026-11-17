/**
 * No tool result may show a Microsoft Graph response body (#408).
 *
 * The Graph client's error message is `API call failed with status NNN:
 * <body>` (or `MIME export failed …`), and a body can carry other people's
 * addresses, policy text or anything else Graph chose to say. Every tool and
 * action runs signed in against a Graph that fails every call, once per
 * mockFailure shape; no result (text, `structuredContent` or `_meta`) may contain
 * the body text, and every error must say what to do next.
 */
const BODY = 'secret body text';

let mockFailure;

jest.mock('../../utils/graph-api', () => {
  const actual = jest.requireActual('../../utils/graph-api');
  const fail = () => Promise.reject(mockFailure());
  return {
    ...actual,
    callGraphAPI: jest.fn(fail),
    callGraphAPIPaginated: jest.fn(fail),
    callGraphAPIBatch: jest.fn(fail),
    callGraphAPIRaw: jest.fn(fail),
  };
});

const graphApi = require('../../utils/graph-api');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');

const call = createRequestHandler(TOOLS);

/** Graph failures the way `utils/graph-api.js` builds them. */
const graphError = (status, code) => () =>
  Object.assign(
    new Error(
      `API call failed with status ${status}: {"error":{"code":"${code}","message":"${BODY} from alice@example.com"}}`
    ),
    { status, graphCode: code }
  );

const SHAPES = [
  ['500', graphError(500, 'InternalServerError')],
  ['400', graphError(400, 'ErrorInvalidRequest')],
  ['404', graphError(404, 'ErrorItemNotFound')],
  ['410', graphError(410, 'SyncStateNotFound')],
  [
    'MIME 503 without properties',
    () => new Error(`MIME export failed with status 503: <html>${BODY}</html>`),
  ],
  [
    'network error',
    () =>
      Object.assign(new Error(`Network error during API call: ${BODY}`), {
        code: 'ECONNRESET',
      }),
  ],
  [
    'unparseable 2xx body',
    () =>
      new Error(
        `Error parsing API response: Unexpected token 's', "${BODY}" is not valid JSON`
      ),
  ],
];

/** A plausible value for a schema property, so validation passes. */
function sampleValue(name, schema) {
  if (schema.enum) return schema.enum[0];
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === 'boolean') return false;
  if (type === 'number' || type === 'integer') return schema.minimum ?? 1;
  if (type === 'array') {
    return [sampleValue(name, schema.items || { type: 'string' })];
  }
  if (type === 'object') return {};
  if (/mail|recipient|^to$|^cc$|^bcc$/i.test(name)) return 'a@example.com';
  if (/date|time|start|end|after|before/i.test(name)) {
    return '2026-01-01T09:00:00Z';
  }
  if (/dir|path/i.test(name)) return require('os').tmpdir();
  return 'x';
}

function fullArgs(tool, action) {
  const args = {};
  for (const [name, schema] of Object.entries(
    tool.inputSchema?.properties || {}
  )) {
    if (['email', 'sharedMailbox', 'kqlQuery', 'dryRun'].includes(name)) {
      continue;
    }
    args[name] = sampleValue(name, schema);
  }
  if (action) args.action = action;
  return args;
}

const cases = [];
for (const tool of TOOLS) {
  if (tool.name === 'auth') continue; // never calls Graph through the client
  const actions = tool.inputSchema?.properties?.action?.enum || [undefined];
  for (const action of actions) {
    const label = action ? `${tool.name} action=${action}` : tool.name;
    for (const [shape, make] of SHAPES) {
      cases.push([`${label}, ${shape}`, tool.name, action, make]);
    }
  }
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

test.each(cases)(
  '%s shows no Graph body',
  async (_label, name, action, make) => {
    mockFailure = make;
    const tool = TOOLS.find((t) => t.name === name);
    const result = await call({
      method: 'tools/call',
      params: { name, arguments: fullArgs(tool, action) },
      id: 1,
    });
    const all = JSON.stringify(result);
    expect({ name, action, leaked: all.includes(BODY) }).toEqual({
      name,
      action,
      leaked: false,
    });
    expect(all).not.toContain('API call failed');
    expect(all).not.toContain('alice@example.com');
    // A failure that reached Graph says what to do next. (Argument errors
    // returned before any request are covered elsewhere.)
    const reachedGraph = [
      graphApi.callGraphAPI,
      graphApi.callGraphAPIPaginated,
      graphApi.callGraphAPIBatch,
      graphApi.callGraphAPIRaw,
    ].some((fn) => fn.mock.calls.length > 0);
    if (result.isError && reachedGraph) {
      expect({ name, action, text: result.content[0].text }).toEqual({
        name,
        action,
        text: expect.stringContaining('Next step:'),
      });
    }
  }
);

test('a Graph failure that escapes its handler shows status and code only', async () => {
  const thrower = createRequestHandler([
    {
      name: 'search-emails',
      inputSchema: { type: 'object', properties: {} },
      handler: () => Promise.reject(graphError(502, 'BadGateway')()),
    },
  ]);

  const result = await thrower({
    method: 'tools/call',
    params: { name: 'search-emails', arguments: {} },
    id: 1,
  });

  expect(result.isError).toBe(true);
  expect(result.content[0].text).toBe(
    'Error processing tool call (502 BadGateway).'
  );
});

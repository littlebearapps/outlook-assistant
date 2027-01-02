/**
 * Tool errors must look like errors (#275).
 *
 * Signed out, no tool call can succeed: each one fails either validation or
 * the sign-in check. Every result must carry `isError: true`, or clients and
 * models treat the failure as a success. Auth failures must point to the
 * real `auth` tool, not the long-gone 'authenticate' tool.
 *
 * Each tool/action runs twice: with only `action` (hits validation), and
 * with every schema property filled in (gets further, usually to the sign-in
 * check).
 */
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const { takenArgs } = require('../helpers/action-args');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');
const { AUTH_NEXT_STEP } = require('../../utils/tool-error');
const { ownError } = require('../../utils/graph-failure');

const call = createRequestHandler(TOOLS);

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
  if (/mail|recipient|attendee|^to$|^cc$|^bcc$/i.test(name)) {
    return 'a@example.com';
  }
  if (/date|time|start|end|after|before/i.test(name)) {
    return '2026-01-01T09:00:00';
  }
  return 'x';
}

function fullArgs(tool, action) {
  const args = {};
  for (const [name, schema] of Object.entries(
    tool.inputSchema?.properties || {}
  )) {
    // Aliases and mailbox targeting add their own validation paths; the
    // shared-mailbox suites cover those.
    if (['email', 'sharedMailbox', 'id', 'kqlQuery'].includes(name)) continue;
    args[name] = sampleValue(name, schema);
  }
  if (action) args.action = action;
  return takenArgs(tool.name, action, args);
}

const cases = [];
for (const tool of TOOLS) {
  if (tool.name === 'auth') continue; // reports sign-in state; never needs it
  const actions = tool.inputSchema?.properties?.action?.enum || [undefined];
  for (const action of actions) {
    const label = action ? `${tool.name} action=${action}` : tool.name;
    cases.push([`${label} (action only)`, tool.name, action ? { action } : {}]);
    cases.push([`${label} (all params)`, tool.name, fullArgs(tool, action)]);
  }
}

beforeEach(() => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue(null);
});

afterEach(() => {
  jest.restoreAllMocks();
});

test.each(cases)('%s returns isError', async (_label, name, args) => {
  const result = await call({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });
  const text = result.content?.[0]?.text || '';
  expect({ name, args, text, isError: result.isError }).toEqual({
    name,
    args,
    text,
    isError: true,
  });
  if (/Authentication required/.test(text)) {
    expect(text).toContain(AUTH_NEXT_STEP);
  }
});

describe('a session that a setting stops from being renewed (#528)', () => {
  enableSharedMailbox();

  const id = 'AAMkAGI2THVSAAA=';
  const mailTo = { to: 'a@example.com', body: 'x' };
  /**
   * Arguments by tool, or by "tool action", where the sample values above
   * don't get as far as the sign-in.
   */
  const ARGS = {
    'read-email': { id },
    export: { target: 'message', id },
    'access-shared-mailbox': { sharedMailbox: 'team@example.com' },
    'list-events': {},
    attachments: { messageId: id, attachmentId: id },
    'update-email': { id },
    'manage-contact': { id, displayName: 'x' },
    'manage-contact search': { query: 'x' },
    'draft create': { ...mailTo, subject: 'x' },
    'draft update': { id, subject: 'x' },
    'draft send': { id },
    'draft delete': { id },
    'draft reply': { id, body: 'x' },
    'draft reply-all': { id, body: 'x' },
    'draft forward': { ...mailTo, id },
    'mailbox-settings set-auto-replies': { enabled: false },
    'mailbox-settings set-working-hours': { startTime: '09:00' },
  };
  const forAction = (tool, action) => {
    const args = ARGS[`${tool.name} ${action}`] || ARGS[tool.name];
    if (!args) return fullArgs(tool, action);
    return takenArgs(tool.name, action, { ...args, ...(action && { action }) });
  };
  /** One call per tool and action; each has to reach the sign-in. */
  const reaching = TOOLS.filter((tool) => tool.name !== 'auth').flatMap(
    (tool) =>
      (tool.inputSchema?.properties?.action?.enum || [undefined]).map(
        (action) => [tool.name, action, forAction(tool, action)]
      )
  );

  test.each(reaching)('%s %s names the setting', async (name, _a, args) => {
    tokenStorage.getValidAccessToken.mockImplementation(() =>
      Promise.reject(ownError('SETTING TO FIX', { nextStep: 'FIX IT' }))
    );
    const result = await call({
      method: 'tools/call',
      params: { name, arguments: args },
      id: 1,
    });
    const { text } = result.content[0];
    expect(result.isError).toBe(true);
    expect(text).toContain('SETTING TO FIX');
    expect(text).toContain('Next step: FIX IT');
    expect(text).not.toMatch(/Authentication required/);
  });
});

test('a good share of calls get as far as the sign-in check', async () => {
  let authFailures = 0;
  for (const [, name, args] of cases) {
    const result = await call({
      method: 'tools/call',
      params: { name, arguments: args },
      id: 1,
    });
    if (result.content?.[0]?.text?.startsWith('Authentication required.')) {
      authFailures++;
    }
  }
  expect(authFailures).toBeGreaterThanOrEqual(30);
});

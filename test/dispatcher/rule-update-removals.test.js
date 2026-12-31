/**
 * `manage-rules` update with `false` or a blank for something the rule has
 * (#540). It can't switch one setting off, so the call is refused and says
 * how to remove it, rather than changing the rest and reporting success. For
 * something the rule doesn't have, those values are a client's fillers.
 */
jest.mock('../../utils/graph-api', () => ({
  ...jest.requireActual('../../utils/graph-api'),
  callGraphAPI: jest.fn(),
  callGraphAPIPaginated: jest.fn(),
}));

const { callGraphAPI } = require('../../utils/graph-api');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');

const handler = createRequestHandler(TOOLS);
const to = (address) => [{ emailAddress: { address } }];

const RULE = {
  id: 'r',
  displayName: 'R',
  sequence: 1,
  isEnabled: false,
  conditions: { subjectContains: ['invoice'], senderContains: ['shop'] },
  actions: { delete: true, markAsRead: true },
};

/** Every flag and free-text field of an update, as a filler. */
const { properties } = TOOLS.find((t) => t.name === 'manage-rules').inputSchema;
const NOT_SETTINGS = [
  ...['action', 'includeDetails', 'dryRun', 'isEnabled'],
  ...['ruleId', 'ruleName', 'name', 'displayName'],
];
const FILLERS = Object.fromEntries(
  Object.entries(properties)
    .filter(([key, { type, enum: fixed }]) => {
      const text = type === 'string' && !fixed;
      return !NOT_SETTINGS.includes(key) && (text || type === 'boolean');
    })
    .map(([key, { type }]) => [key, type === 'boolean' ? false : ''])
);

async function run(rule, args) {
  callGraphAPI.mockReset().mockImplementation((_token, method, path, body) => {
    if (method !== 'GET') return Promise.resolve({ id: 'r', ...rule, ...body });
    if (path.endsWith('messageRules')) {
      return Promise.resolve({ value: [rule] });
    }
    return Promise.resolve({ id: 'folder-id', displayName: 'Triage' });
  });
  const result = await handler({
    method: 'tools/call',
    params: { name: 'manage-rules', arguments: args },
  });
  return {
    isError: result.isError === true,
    text: result.content[0].text,
    requests: callGraphAPI.mock.calls.map(([, method]) => method),
    sent: callGraphAPI.mock.calls.find(([, method]) => method !== 'GET')?.[3],
  };
}
const update = (rule, args) =>
  run(rule, { action: 'update', ruleId: 'r', ...args });

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  mockSinglePage();
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

/** [parameter, value, the section of the rule, what the rule has there] */
const REMOVALS = [
  ['deleteMessage', false, 'actions', { delete: true }],
  ['deleteMessage', false, 'actions', { permanentDelete: true }],
  ['markAsRead', false, 'actions', { markAsRead: true }],
  ['stopProcessingRules', false, 'actions', { stopProcessingRules: true }],
  ['moveToFolder', '', 'actions', { moveToFolder: 'f' }],
  ['copyToFolder', '', 'actions', { copyToFolder: 'f' }],
  ['forwardTo', '', 'actions', { forwardTo: to('a@example.com') }],
  ['forwardTo', '', 'actions', { forwardAsAttachmentTo: to('a@example.com') }],
  ['redirectTo', '', 'actions', { redirectTo: to('a@example.com') }],
  ['assignCategories', '', 'actions', { assignCategories: ['Work'] }],
  ['exceptHasAttachments', false, 'exceptions', { hasAttachments: true }],
  ['exceptSubjectContains', '', 'exceptions', { subjectContains: ['x'] }],
  ['exceptSenderContains', '', 'exceptions', { senderContains: ['x'] }],
  ['exceptBodyContains', '', 'exceptions', { bodyContains: ['x'] }],
  ['exceptFromAddresses', '', 'exceptions', { fromAddresses: to('a@b.co') }],
  ['containsSubject', '', 'conditions', { subjectContains: ['x'] }],
  ['bodyContains', '', 'conditions', { bodyContains: ['x'] }],
  ['bodyOrSubjectContains', '', 'conditions', { bodyOrSubjectContains: ['x'] }],
  ['senderContains', '', 'conditions', { senderContains: ['x'] }],
  ['recipientContains', '', 'conditions', { recipientContains: ['x'] }],
  ['fromAddresses', '', 'conditions', { fromAddresses: to('a@b.co') }],
  ['sentToAddresses', '', 'conditions', { sentToAddresses: to('a@b.co') }],
  ['hasAttachments', false, 'conditions', { hasAttachments: true }],
  ['sentToMe', false, 'conditions', { sentToMe: true }],
  ['sentOnlyToMe', false, 'conditions', { sentOnlyToMe: true }],
  ['sentCcMe', false, 'conditions', { sentCcMe: true }],
  ['isAutomaticReply', false, 'conditions', { isAutomaticReply: true }],
];

describe.each(REMOVALS)('%s: %j on a rule with %s %j', (...row) => {
  const [param, value, section, has] = row;
  const rule = { ...RULE, [section]: has };

  test.each([
    ['with another change', { isEnabled: true }],
    ['alone', {}],
    ['in a dry run', { isEnabled: true, dryRun: true }],
  ])('is refused by name %s', async (_name, args) => {
    const result = await update(rule, { [param]: value, ...args });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/refused/);
    expect(result.text).toContain(`\`${param}\``);
    expect(result.text).toMatch(/Next steps?:/);
    expect(result.requests).toEqual(['GET']);
    expect(/^DRY RUN/.test(result.text)).toBe(Boolean(args.dryRun));
  });

  test('is a filler on a rule without it', async () => {
    const plain = { ...RULE, [section]: { headerContains: ['x'] } };
    const result = await update(plain, { [param]: value, isEnabled: true });
    expect(result.isError).toBe(false);
    expect(result.sent).toEqual({ isEnabled: true });
  });
});

test('fillers in every field leave a rule that uses none of them alone', async () => {
  expect(Object.keys(FILLERS)).toHaveLength(25);
  const rule = {
    ...RULE,
    conditions: { headerContains: ['x'] },
    actions: { markImportance: 'high' },
  };
  const result = await update(rule, { ...FILLERS, isEnabled: true });
  expect(result.isError).toBe(false);
  expect(result.sent).toEqual({ isEnabled: true });
});

test('every setting refused at once is named', async () => {
  const { text } = await update(RULE, { ...FILLERS, isEnabled: true });
  for (const name of [
    ...['deleteMessage', 'markAsRead', 'containsSubject', 'senderContains'],
  ]) {
    expect(text).toContain(`\`${name}\``);
  }
  expect(text).not.toMatch(/`(hasAttachments|forwardTo|exceptBodyContains)`/);
});

test('replacing the section in the same call removes it, as asked', async () => {
  const result = await update(RULE, { deleteMessage: false, markAsRead: true });
  expect(result.isError).toBe(false);
  expect(result.sent).toEqual({ actions: { markAsRead: true } });
});

test('replacing one section does not excuse another', async () => {
  const rule = { ...RULE, exceptions: { subjectContains: ['x'] } };
  const args = { containsSubject: 'bill', exceptSubjectContains: '' };
  const result = await update(rule, args);
  expect(result.isError).toBe(true);
  expect(result.sent).toBeUndefined();
});

describe('the next step', () => {
  test('gives the actions to keep, ready to pass', async () => {
    const { text } = await update(RULE, { deleteMessage: false });
    expect(text).toMatch(/markAsRead: true/);
  });

  test('following it works', async () => {
    const result = await update(RULE, { markAsRead: true });
    expect(result.sent.actions).toEqual({ markAsRead: true });
  });

  test('says when the last action, condition or exception can not go', async () => {
    const only = { ...RULE, actions: { delete: true } };
    const action = await update(only, { deleteMessage: false });
    expect(action.text).toMatch(/only action/);
    expect(action.text).toMatch(/action=delete/);
    const rule = { ...RULE, exceptions: { hasAttachments: true } };
    const exception = await update(rule, { exceptHasAttachments: false });
    expect(exception.text).toMatch(/only exception/);
    expect(exception.text).toMatch(/Outlook/);
  });

  test.each([
    ['this tool cannot set', { forwardAsAttachmentTo: to('a@example.com') }],
    ['holds a comma', { assignCategories: ['Bills, unpaid'] }],
  ])('never offers a kept action it %s', async (_name, other) => {
    const rule = { ...RULE, actions: { delete: true, ...other } };
    const { text } = await update(rule, { deleteMessage: false });
    expect(text).toMatch(/Outlook/);
    expect(text).not.toMatch(/(forwardTo|assignCategories): "/);
  });
});

test.each([
  ['create', { name: 'New', containsSubject: 'x', markAsRead: true }],
])('%s still takes fillers as left out', async (action, args) => {
  const result = await run(RULE, { ...FILLERS, action, ...args });
  expect(result.isError).toBe(false);
  expect(result.sent.actions).toEqual({ markAsRead: true });
  expect(result.sent.conditions).toEqual({ subjectContains: ['x'] });
  expect(result.sent).not.toHaveProperty('exceptions');
});

describe('the values a next step gives', () => {
  /** Reads `name: value` pairs back out of the step, as a client would. */
  const argsIn = (text) => {
    const [, list] = /replaces them all: (.*)\.$/m.exec(text);
    const pairs = list.matchAll(/(\w+): (true|"(?:[^"\\]|\\.)*")/g);
    return Object.fromEntries(
      [...pairs].map(([, name, value]) => [name, JSON.parse(value)])
    );
  };
  const FOLDER = `AAMk${'A'.repeat(116)}=`;

  test.each([
    [
      { deleteMessage: false },
      'actions',
      {
        ...{ moveToFolder: FOLDER, forwardTo: to('a@example.com') },
        ...{ assignCategories: ['Work', 'Say "hi"'], markImportance: 'high' },
        stopProcessingRules: true,
      },
      { delete: true, permanentDelete: true },
    ],
    [
      { exceptHasAttachments: false },
      'exceptions',
      { subjectContains: ['a  b', 'c\\d'], fromAddresses: to('a@b.co') },
      { hasAttachments: true },
    ],
    [
      { senderContains: '', sentToMe: false },
      'conditions',
      { subjectContains: ['x'], hasAttachments: true, importance: 'low' },
      { senderContains: ['shop'], sentToMe: true },
    ],
    [
      { hasAttachments: false },
      'conditions',
      { subjectContains: ['[2026]'] },
      { hasAttachments: true },
    ],
  ])('for %j keep the rest as it was', async (args, section, keep, going) => {
    const rule = { ...RULE, [section]: { ...keep, ...going } };
    const refused = await update(rule, args);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('replaces them all:');
    const { sent } = await update(rule, argsIn(refused.text));
    const folder = keep.moveToFolder ? { moveToFolder: 'folder-id' } : {};
    expect(sent).toEqual({ [section]: { ...keep, ...folder } });
  });
});

test('a keyword the tool would refuse is never suggested', async () => {
  const conditions = { hasAttachments: true, subjectContains: ['["x"]'] };
  const { text, isError } = await update(
    { ...RULE, conditions },
    { hasAttachments: false }
  );
  expect(isError).toBe(true);
  expect(text).not.toContain('pass the conditions');
  expect(text).toContain("this tool can't write these again");
});

test('a JSON list with a non-breaking space around it is still refused', async () => {
  const containsSubject = '\u00a0["invoice"]\u00a0';
  const { text, isError, sent } = await update(RULE, { containsSubject });
  expect(isError).toBe(true);
  expect(text).toContain('JSON-encoded array');
  expect(sent).toBeUndefined();
});

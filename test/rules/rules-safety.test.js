// manage-rules safety (#273): a rule whose forwarding is blocked by
// OUTLOOK_ALLOWED_RECIPIENTS is refused whole (never saved minus the
// forward), dry runs don't use up a rate-limit slot, and reorder counts
// towards the manage-rules limit like every other write.
//
// The rate-limit counters live in utils/safety.js module state, so each test
// loads fresh copies of the handlers and their mocks.

jest.mock('../../utils/graph-api');
jest.mock('../../auth', () => ({ ensureAuthenticated: jest.fn() }));
jest.mock('../../folder/resolve', () => ({
  ...jest.requireActual('../../folder/resolve'),
  resolveFolder: jest.fn(),
}));

const LIMIT_ENV = 'OUTLOOK_MAX_MANAGE_RULES_PER_SESSION';
const ALLOWLIST_ENV = 'OUTLOOK_ALLOWED_RECIPIENTS';

const mockRules = [
  {
    id: 'rule-1',
    displayName: 'Move newsletters',
    isEnabled: true,
    sequence: 1,
    conditions: {
      fromAddresses: [{ emailAddress: { address: 'news@example.com' } }],
    },
    actions: { markAsRead: true },
  },
];

let callGraphAPI;
let ensureAuthenticated;
let handleCreateRule;
let handleUpdateRule;
let handleEditRuleSequence;
let handleDeleteRule;
const savedEnv = {};

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  jest.resetModules();
  mockSinglePage();
  for (const key of [LIMIT_ENV, ALLOWLIST_ENV]) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  ({ callGraphAPI } = require('../../utils/graph-api'));
  ({ ensureAuthenticated } = require('../../auth'));
  ensureAuthenticated.mockResolvedValue('test_token');
  handleCreateRule = require('../../rules/create');
  handleUpdateRule = require('../../rules/update');
  ({ handleEditRuleSequence, handleDeleteRule } = require('../../rules'));
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const writeCalls = () =>
  callGraphAPI.mock.calls.filter(([, method]) => method !== 'GET');

describe('allowlist-blocked forwarding refuses the whole rule', () => {
  beforeEach(() => {
    process.env[ALLOWLIST_ENV] = 'example.com';
  });

  it('refuses create when forwardTo has a blocked address', async () => {
    const result = await handleCreateRule({
      name: 'Forward invoices',
      containsSubject: 'invoice',
      markAsRead: true,
      forwardTo: 'ok@example.com, leak@evil.test',
    });

    expect(result.isError).toBe(true);
    const text = result.content[0].text;
    expect(text).toContain('leak@evil.test');
    expect(text).not.toContain('ok@example.com');
    expect(text).toContain('forwardTo');
    expect(text).toContain('OUTLOOK_ALLOWED_RECIPIENTS');
    expect(text).toContain('Next step:');
    expect(writeCalls()).toHaveLength(0);
  });

  it('refuses create when only redirectTo is blocked, even with a valid forward', async () => {
    const result = await handleCreateRule({
      name: 'Redirect',
      containsSubject: 'invoice',
      forwardTo: 'ok@example.com',
      redirectTo: 'other@evil.test',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('redirectTo');
    expect(result.content[0].text).toContain('other@evil.test');
    expect(writeCalls()).toHaveLength(0);
  });

  it('a create dry run reports that the rule would be refused', async () => {
    const result = await handleCreateRule({
      name: 'Forward invoices',
      containsSubject: 'invoice',
      forwardTo: 'leak@evil.test',
      dryRun: true,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/DRY RUN/);
    expect(result.content[0].text).toMatch(/would be refused/);
    expect(result.content[0].text).toContain('leak@evil.test');
    expect(writeCalls()).toHaveLength(0);
  });

  it('refuses update when forwardTo has a blocked address', async () => {
    callGraphAPI.mockResolvedValue({ value: mockRules });

    const result = await handleUpdateRule({
      ruleName: 'Move newsletters',
      forwardTo: 'leak@evil.test',
      markAsRead: true,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('leak@evil.test');
    expect(result.content[0].text).toContain('Next step:');
    expect(writeCalls()).toHaveLength(0);
  });

  it('an update dry run reports that the update would be refused', async () => {
    callGraphAPI.mockResolvedValue({ value: mockRules });

    const result = await handleUpdateRule({
      ruleName: 'Move newsletters',
      redirectTo: 'leak@evil.test',
      dryRun: true,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/DRY RUN/);
    expect(result.content[0].text).toMatch(/would be refused/);
    expect(result.content[0].text).toContain('leak@evil.test');
    expect(writeCalls()).toHaveLength(0);
  });

  it('still creates a rule whose recipients are all allowed', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: [] })
      .mockResolvedValueOnce({ id: 'new-rule-id' });

    const result = await handleCreateRule({
      name: 'Forward invoices',
      containsSubject: 'invoice',
      forwardTo: 'ok@example.com',
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('Successfully created rule');
    expect(writeCalls()[0][3].actions.forwardTo).toEqual([
      { emailAddress: { address: 'ok@example.com' } },
    ]);
  });
});

describe('manage-rules rate limit', () => {
  beforeEach(() => {
    process.env[LIMIT_ENV] = '1';
  });

  it('a create dry run does not use up a slot', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    const preview = await handleCreateRule({
      name: 'Rule',
      containsSubject: 'x',
      markAsRead: true,
      dryRun: true,
    });
    expect(preview.content[0].text).toMatch(/\(not (created|applied)\)/);

    callGraphAPI
      .mockResolvedValueOnce({ value: [] })
      .mockResolvedValueOnce({ id: 'new-rule-id' });
    const created = await handleCreateRule({
      name: 'Rule',
      containsSubject: 'x',
      markAsRead: true,
    });
    expect(created.isError).toBeUndefined();
    expect(created.content[0].text).toContain('Successfully created rule');
  });

  it('an update dry run does not use up a slot', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    const preview = await handleUpdateRule({
      ruleName: 'Move newsletters',
      isEnabled: false,
      dryRun: true,
    });
    expect(preview.content[0].text).toMatch(/\(not (created|applied)\)/);

    callGraphAPI
      .mockResolvedValueOnce({ value: mockRules })
      .mockResolvedValueOnce({});
    const updated = await handleUpdateRule({
      ruleName: 'Move newsletters',
      isEnabled: false,
    });
    expect(updated.isError).toBeUndefined();
    expect(updated.content[0].text).toContain('Successfully updated');
  });

  it('a dry run still previews once the limit is reached', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: [] })
      .mockResolvedValueOnce({ id: 'new-rule-id' });
    const first = await handleCreateRule({
      name: 'A',
      containsSubject: 'x',
      markAsRead: true,
    });
    expect(first.isError).toBeUndefined();

    callGraphAPI.mockResolvedValueOnce({ value: [] });
    const preview = await handleCreateRule({
      name: 'B',
      containsSubject: 'x',
      markAsRead: true,
      dryRun: true,
    });
    expect(preview.isError).toBeUndefined();
    expect(preview.content[0].text).toMatch(/\(not (created|applied)\)/);
  });

  it('returns isError once the limit is reached on create', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: [] })
      .mockResolvedValueOnce({ id: 'new-rule-id' });
    const first = await handleCreateRule({
      name: 'A',
      containsSubject: 'x',
      markAsRead: true,
    });
    expect(first.isError).toBeUndefined();

    callGraphAPI.mockResolvedValueOnce({ value: [] });
    const second = await handleCreateRule({
      name: 'B',
      containsSubject: 'x',
      markAsRead: true,
    });
    expect(second.isError).toBe(true);
    expect(second.content[0].text).toMatch(/Rate limit reached/);
    expect(writeCalls()).toHaveLength(1);
  });

  it('counts reorder against the limit', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: mockRules })
      .mockResolvedValueOnce({});
    const first = await handleEditRuleSequence({
      ruleName: 'Move newsletters',
      sequence: 5,
    });
    expect(first.isError).toBeUndefined();

    callGraphAPI.mockResolvedValue({ value: mockRules });
    const second = await handleEditRuleSequence({
      ruleName: 'Move newsletters',
      sequence: 6,
    });
    expect(second.isError).toBe(true);
    expect(second.content[0].text).toMatch(/Rate limit reached/);
    expect(writeCalls()).toHaveLength(1);
  });

  // #279: delete checked the limit before its arguments, so a call with no
  // rule or an unknown rule used up a slot without deleting anything.
  it('a delete with no rule does not use up a slot', async () => {
    const missing = await handleDeleteRule({});
    expect(missing.isError).toBe(true);
    expect(missing.content[0].text).toMatch(/ruleName or ruleId/);

    callGraphAPI
      .mockResolvedValueOnce({ value: mockRules })
      .mockResolvedValueOnce({});
    const deleted = await handleDeleteRule({ ruleId: 'rule-1' });
    expect(deleted.isError).toBeUndefined();
    expect(writeCalls()).toHaveLength(1);
  });

  it('a delete of an unknown rule ID does not use up a slot (#376)', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    const unknown = await handleDeleteRule({ ruleId: 'rule-9' });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toMatch(/not found/);

    callGraphAPI
      .mockResolvedValueOnce({ value: mockRules })
      .mockResolvedValueOnce({});
    const deleted = await handleDeleteRule({ ruleId: 'rule-1' });
    expect(deleted.isError).toBeUndefined();
    expect(writeCalls()).toHaveLength(1);
  });

  it('a by-ID delete after a failed listing still counts against the limit (#376 review)', async () => {
    const unavailable = () =>
      new Error(
        'API call failed with status 503: {"error":{"code":"ServiceUnavailable"}}'
      );
    callGraphAPI.mockRejectedValueOnce(unavailable()).mockResolvedValueOnce({});
    const first = await handleDeleteRule({ ruleId: 'rule-1' });
    expect(first.isError).toBeUndefined();

    callGraphAPI.mockClear();
    const second = await handleDeleteRule({ ruleId: 'rule-2' });
    expect(second.isError).toBe(true);
    expect(second.content[0].text).toMatch(/Rate limit reached/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('a delete of an unknown rule does not use up a slot', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    const unknown = await handleDeleteRule({ ruleName: 'No such rule' });
    expect(unknown.isError).toBe(true);
    expect(unknown.content[0].text).toMatch(/not found/);

    callGraphAPI
      .mockResolvedValueOnce({ value: mockRules })
      .mockResolvedValueOnce({});
    const deleted = await handleDeleteRule({ ruleName: 'Move newsletters' });
    expect(deleted.isError).toBeUndefined();
    expect(deleted.content[0].text).toContain('Successfully deleted rule');
  });

  it('counts delete against the limit', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: mockRules })
      .mockResolvedValueOnce({});
    const first = await handleDeleteRule({ ruleId: 'rule-1' });
    expect(first.isError).toBeUndefined();

    const second = await handleDeleteRule({ ruleId: 'rule-2' });
    expect(second.isError).toBe(true);
    expect(second.content[0].text).toMatch(/Rate limit reached/);
    expect(writeCalls()).toHaveLength(1);
  });

  it('shares one manage-rules limit between reorder and create', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: mockRules })
      .mockResolvedValueOnce({});
    await handleEditRuleSequence({ ruleName: 'Move newsletters', sequence: 5 });

    callGraphAPI.mockResolvedValue({ value: [] });
    const created = await handleCreateRule({
      name: 'B',
      containsSubject: 'x',
      markAsRead: true,
    });
    expect(created.isError).toBe(true);
    expect(created.content[0].text).toMatch(/Rate limit reached/);
  });
});

// #376: with the limit at 0 (or used up), create read the rule list before
// the limit refused it. Every real write now checks first; dry runs still
// preview, and a refusal still uses up no slot.
describe('a blocked or used-up limit refuses before any Graph request (#376)', () => {
  const CREATE = { name: 'Rule', containsSubject: 'x', markAsRead: true };

  it.each([
    ['create', () => handleCreateRule(CREATE)],
    [
      'update',
      () =>
        handleUpdateRule({ ruleName: 'Move newsletters', isEnabled: false }),
    ],
    [
      'reorder',
      () =>
        handleEditRuleSequence({ ruleName: 'Move newsletters', sequence: 5 }),
    ],
    [
      'delete by name',
      () => handleDeleteRule({ ruleName: 'Move newsletters' }),
    ],
    ['delete by ID', () => handleDeleteRule({ ruleId: 'rule-1' })],
  ])('%s with the limit at 0', async (_label, call) => {
    process.env[LIMIT_ENV] = '0';
    callGraphAPI.mockResolvedValue({ value: mockRules });

    const result = await call();

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/manage-rules is blocked/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('a create dry run still previews with the limit at 0', async () => {
    process.env[LIMIT_ENV] = '0';
    callGraphAPI.mockResolvedValue({ value: [] });

    const preview = await handleCreateRule({ ...CREATE, dryRun: true });

    expect(preview.isError).toBeUndefined();
    expect(preview.content[0].text).toMatch(/\(not (created|applied)\)/);
  });

  it('a used-up limit refuses create before reading the rules', async () => {
    process.env[LIMIT_ENV] = '1';
    callGraphAPI
      .mockResolvedValueOnce({ value: [] })
      .mockResolvedValueOnce({ id: 'new-rule-id' });
    expect((await handleCreateRule(CREATE)).isError).toBeUndefined();

    callGraphAPI.mockClear();
    const second = await handleCreateRule({ ...CREATE, name: 'B' });
    expect(second.isError).toBe(true);
    expect(second.content[0].text).toMatch(/Rate limit reached/);
    expect(callGraphAPI).not.toHaveBeenCalled();
  });
});

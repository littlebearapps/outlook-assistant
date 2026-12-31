/**
 * Rules that share a name (#441).
 *
 * `ruleName` used to act on whichever match Graph listed first, so a delete
 * could remove the wrong rule. An ambiguous name now refuses before any
 * write, and creating or renaming into a duplicate says so.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const RULES = [
  { id: 'id-one', displayName: 'dup', sequence: 1, isEnabled: true },
  { id: 'id-other', displayName: 'Other', sequence: 2, isEnabled: true },
  { id: 'id-two', displayName: 'dup', sequence: 3, isEnabled: false },
  { id: 'id-case', displayName: 'DUP', sequence: 4, isEnabled: true },
];
const CREATE = { action: 'create', containsSubject: 'x', markAsRead: true };

let callGraphAPI;
let rules;
let savedEnv;

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  savedEnv = { ...process.env };
  delete process.env.OUTLOOK_MAX_EMAILS_PER_SESSION;
  delete process.env.OUTLOOK_ALLOWED_RECIPIENTS;
  process.env.OUTLOOK_MAX_MANAGE_RULES_PER_SESSION = '5';
  jest.resetModules();
  mockSinglePage();
  rules = RULES.map((r) => ({ ...r }));
  ({ callGraphAPI } = require('../../utils/graph-api'));
  callGraphAPI.mockReset().mockImplementation((_t, method, _path, body) => {
    if (method === 'GET') return Promise.resolve({ value: [...rules] });
    if (method === 'POST') {
      const made = { ...body, id: 'id-new' };
      rules.push(made);
      return Promise.resolve(made);
    }
    return Promise.resolve({});
  });
  require('../../auth').ensureAuthenticated.mockResolvedValue('token');
});

afterEach(() => {
  process.env = savedEnv;
});

const run = (args) =>
  require('../../rules')
    .rulesTools.find((t) => t.name === 'manage-rules')
    .handler(args);
const text = (result) => result.content[0].text;
const calls = (method) =>
  callGraphAPI.mock.calls.filter(([, m]) => m === method);
const writes = () => callGraphAPI.mock.calls.filter(([, m]) => m !== 'GET');
const used = () =>
  require('../../utils/safety')
    .describeSessionLimits()
    .find((line) => line.startsWith('manage-rules:'));

const BY_NAME = [
  ['delete', { action: 'delete' }],
  ['update', { action: 'update', isEnabled: false }],
  ['update dry run', { action: 'update', isEnabled: false, dryRun: true }],
  ['reorder', { action: 'reorder', sequence: 9 }],
];

describe.each(BY_NAME)('%s', (_label, args) => {
  test('refuses a name two rules share, listing both', async () => {
    const result = await run({ ...args, ruleName: 'dup' });

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/2 rules are named "dup"/);
    expect(text(result)).toMatch(/id-one.*sequence 1, enabled/);
    expect(text(result)).toMatch(/id-two.*sequence 3, disabled/);
    expect(text(result)).not.toMatch(/id-other|id-case/);
    expect(text(result)).toMatch(/Next step: .*`ruleId`/);
    expect(writes()).toHaveLength(0);
    expect(used()).toContain('0 used');
  });

  test('ruleId picks one of them, even with the shared name', async () => {
    const result = await run({ ...args, ruleName: 'dup', ruleId: 'id-two' });

    expect(result.isError).toBeUndefined();
    if (args.dryRun) {
      expect(writes()).toHaveLength(0);
    } else {
      expect(writes()).toHaveLength(1);
      expect(writes()[0][2]).toMatch(/\/id-two$/);
    }
  });

  test('a name matches exactly, case included', async () => {
    const result = await run({ ...args, ruleName: 'DUP' });
    expect(result.isError).toBeUndefined();
  });

  test('an unknown ruleId writes nothing', async () => {
    const result = await run({ ...args, ruleId: 'nope' });
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/nope.*not found/);
    expect(text(result)).toMatch(/Next step:/);
    expect(writes()).toHaveLength(0);
  });
});

test('reorder by ruleId alone names the rule', async () => {
  const result = await run({
    action: 'reorder',
    ruleId: 'id-other',
    sequence: 9,
  });
  expect(text(result)).toMatch(/sequence of rule "Other"/);
  expect(writes()[0][2]).toMatch(/\/id-other$/);
});

describe('creating a rule whose name is taken', () => {
  test.each([
    ['automatic sequence', {}],
    ['given sequence', { sequence: 7 }],
  ])('is allowed, with a warning (%s)', async (_label, extra) => {
    const result = await run({ ...CREATE, ...extra, name: 'Other' });

    expect(result.isError).toBeUndefined();
    expect(text(result)).toMatch(/Successfully created/);
    expect(text(result)).toMatch(/already named "Other".*id-other/);
    expect(text(result)).toMatch(/`ruleId`/);
    expect(text(result).match(/id-new/g)).toHaveLength(1);
    // No request beyond the ones a create already makes.
    expect(calls('GET')).toHaveLength(extra.sequence ? 1 : 2);
  });

  test.each([
    ['automatic sequence', {}],
    ['given sequence', { sequence: 7 }],
  ])('the dry run warns too (%s)', async (_label, extra) => {
    const result = await run({
      ...CREATE,
      ...extra,
      name: 'dup',
      dryRun: true,
    });
    expect(result.isError).toBeUndefined();
    expect(text(result)).toMatch(/2 rules are already named "dup"/);
    expect(text(result)).toMatch(/id-one/);
    expect(text(result)).toMatch(/id-two/);
    expect(calls('GET')).toHaveLength(1);
    expect(writes()).toHaveLength(0);
  });

  test('a new name gives no warning', async () => {
    for (const dryRun of [true, false]) {
      const result = await run({ ...CREATE, name: 'Fresh', dryRun });
      expect(text(result)).not.toMatch(/already named/);
    }
  });

  test('says so when the names could not be checked', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(new Error('API call failed with status 503: secret'), {
        status: 503,
      })
    );
    const result = await run({ ...CREATE, name: 'dup', dryRun: true });
    expect(result.isError).toBeUndefined();
    expect(text(result)).toMatch(/couldn't be checked/);
    expect(text(result)).not.toContain('secret');
  });
});

describe('renaming a rule to a name in use', () => {
  test.each([true, false])('warns (dryRun: %s)', async (dryRun) => {
    const result = await run({
      action: 'update',
      ruleId: 'id-other',
      name: 'DUP',
      dryRun,
    });
    expect(result.isError).toBeUndefined();
    expect(text(result)).toMatch(/already named "DUP".*id-case/);
  });

  test('keeping its own name gives no warning', async () => {
    const result = await run({
      action: 'update',
      ruleId: 'id-other',
      name: 'Other',
      isEnabled: false,
    });
    expect(text(result)).not.toMatch(/already named/);
  });
});

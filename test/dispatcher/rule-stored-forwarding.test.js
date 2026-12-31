/**
 * `manage-rules` with OUTLOOK_ALLOWED_RECIPIENTS set, on a rule that already
 * sends matching mail to an address that isn't on the list. A call can't turn
 * it on, change what it matches or move it; turning it off, renaming it,
 * deleting it and replacing the forwarding still work.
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
const ENV = 'OUTLOOK_ALLOWED_RECIPIENTS';
const LIMIT = 'OUTLOOK_MAX_MANAGE_RULES_PER_SESSION';
const OUTSIDE = 'outside@example.net';
const saved = { [ENV]: process.env[ENV], [LIMIT]: process.env[LIMIT] };

const to = (...addresses) =>
  addresses.map((address) => ({ emailAddress: { address } }));
const rule = (isEnabled, actions = { forwardTo: to(OUTSIDE) }, more = {}) => ({
  id: 'r',
  displayName: 'Ops',
  sequence: 3,
  isEnabled,
  conditions: { subjectContains: ['invoice'] },
  actions,
  ...more,
});

async function run(stored, args) {
  callGraphAPI.mockReset().mockImplementation((_token, method, path, body) => {
    if (method === 'PATCH') return Promise.resolve({ ...stored, ...body });
    if (method !== 'GET') return Promise.resolve({});
    if (path.endsWith('messageRules')) {
      return Promise.resolve({
        value: [
          { ...rule(true, { markAsRead: true }), id: 'other', sequence: 1 },
          stored,
        ],
      });
    }
    return Promise.reject(new Error('API call failed with status 404: {}'));
  });
  const result = await handler({
    method: 'tools/call',
    params: { name: 'manage-rules', arguments: { ruleId: 'r', ...args } },
  });
  return {
    isError: result.isError === true,
    text: result.content[0].text,
    requests: callGraphAPI.mock.calls.map(([, method]) => method),
    write: callGraphAPI.mock.calls.find(([, method]) => method !== 'GET'),
  };
}
const update = (stored, args) => run(stored, { action: 'update', ...args });
const reorder = (stored, sequence) =>
  run(stored, { action: 'reorder', sequence });

function expectRefused(result, ...named) {
  expect(result.isError).toBe(true);
  expect(result.text).toMatch(/refused/);
  expect(result.text).toContain(ENV);
  expect(result.text).toContain('"Ops"');
  expect(result.text).toContain('Nothing was changed');
  expect(result.text).toMatch(/Next steps?:/);
  for (const name of named) expect(result.text).toContain(name);
  // One read of the rule list: no folder lookup, no write.
  expect(result.requests).toEqual(['GET']);
}
function expectWritten(result, body) {
  expect(result.text).not.toMatch(/refused/);
  expect(result.isError).toBe(false);
  expect(result.write[1]).toBe('PATCH');
  expect(result.write[3]).toEqual(body);
}

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  mockSinglePage();
  process.env[ENV] = 'example.com';
  delete process.env[LIMIT];
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const KEYS = ['forwardTo', 'redirectTo', 'forwardAsAttachmentTo'];

describe.each(KEYS)('a stored %s that is not allowed', (key) => {
  const actions = { [key]: to('ok@example.com', OUTSIDE), markAsRead: true };

  test.each([false, true])(
    'turning the rule on (dryRun: %s)',
    async (dryRun) => {
      const result = await update(rule(false, actions), {
        isEnabled: true,
        dryRun,
      });
      expectRefused(result, `${key}: ${OUTSIDE}`, 'turn it on');
      expect(result.text).not.toContain(`${key}: ok@example.com`);
      expect(result.text.startsWith('DRY RUN')).toBe(dryRun);
    }
  );

  test.each([
    ['conditions', { containsSubject: 'a' }],
    ['exceptions', { exceptSubjectContains: 'a' }],
    ['order', { sequence: 1 }],
  ])('changing the %s while it is on', async (what, args) => {
    for (const dryRun of [false, true]) {
      const result = await update(rule(true, actions), { ...args, dryRun });
      expectRefused(result, OUTSIDE, `change its ${what}`);
    }
  });

  test('moving it with reorder while it is on', async () => {
    for (const sequence of [1, 9]) {
      expectRefused(await reorder(rule(true, actions), sequence), OUTSIDE);
    }
  });

  test('a kept forward counts when only other parts are named', async () => {
    const args = { isEnabled: true, containsSubject: 'a', name: 'New' };
    const result = await update(rule(false, actions), args);
    expectRefused(result, OUTSIDE, 'turn it on or change its conditions');
  });
});

describe('what still works on such a rule', () => {
  const both = { forwardTo: to(OUTSIDE), markAsRead: true };

  test.each([
    ['turning it off', { isEnabled: false }, { isEnabled: false }],
    ['renaming it', { name: 'New' }, { displayName: 'New' }],
    [
      'renaming it with isEnabled: true filled in',
      { name: 'New', isEnabled: true },
      { displayName: 'New' },
    ],
    [
      'renaming it with its own sequence filled in',
      { name: 'New', sequence: 3 },
      { displayName: 'New' },
    ],
    [
      'turning it off with its own sequence filled in',
      { isEnabled: false, sequence: 3 },
      { isEnabled: false },
    ],
    [
      'turning it off with everything else changed',
      { isEnabled: false, containsSubject: 'a', name: 'New', sequence: 1 },
      {
        displayName: 'New',
        isEnabled: false,
        sequence: 1,
        conditions: { subjectContains: ['a'] },
      },
    ],
    [
      'replacing the forwarding with an allowed address, and more',
      { forwardTo: 'ok@example.com', containsSubject: 'a', sequence: 1 },
      {
        sequence: 1,
        conditions: { subjectContains: ['a'] },
        actions: { forwardTo: to('ok@example.com') },
      },
    ],
    [
      'removing the forwarding, and more',
      { markAsRead: true, exceptSubjectContains: 'a' },
      {
        actions: { markAsRead: true },
        exceptions: { subjectContains: ['a'] },
      },
    ],
  ])('%s', async (_name, args, body) => {
    expectWritten(await update(rule(true, both), args), body);
    const preview = await update(rule(true, both), { ...args, dryRun: true });
    expect(preview.isError).toBe(false);
    expect(preview.write).toBeUndefined();
  });

  test('turning it on while replacing the forwarding', async () => {
    const args = { isEnabled: true, markAsRead: true };
    const body = { isEnabled: true, actions: { markAsRead: true } };
    expectWritten(await update(rule(false, both), args), body);
  });

  test('changing it while it is off and stays off', async () => {
    const result = await update(rule(false, both), { containsSubject: 'a' });
    expectWritten(result, { conditions: { subjectContains: ['a'] } });
    expectWritten(await reorder(rule(false, both), 1), { sequence: 1 });
  });

  test('deleting it', async () => {
    const result = await run(rule(true, both), { action: 'delete' });
    expect(result.isError).toBe(false);
    expect(result.write[1]).toBe('DELETE');
  });

  // The rule was read a moment ago: sending what it had then could undo what
  // the user changed since, such as turning it off.
  test.each([
    ['isEnabled: true when it is on', { isEnabled: true }],
    ['the sequence it has', { sequence: 3 }],
    ['both', { isEnabled: true, sequence: 3 }],
  ])('%s, and nothing else, sends nothing', async (_name, args) => {
    for (const dryRun of [false, true]) {
      const result = await update(rule(true, both), { ...args, dryRun });
      expect(result.isError).toBe(false);
      expect(result.text).toMatch(/is already on|already has sequence 3/);
      expect(result.write).toBeUndefined();
      // What the rule does is shown as for any other update.
      expect(result.text).toMatch(/^WARNING: .*outside@example\.net/m);
      expect(result.text).toContain('Mark as read');
      expect(result.text.includes('AFTER UPDATE:')).toBe(dryRun);
      expect(result.text.startsWith('DRY RUN')).toBe(dryRun);
    }
  });

  test('reorder to the place it already has sends nothing', async () => {
    const result = await reorder(rule(true, both), 3);
    expect(result.isError).toBe(false);
    expect(result.text).toMatch(/already has sequence 3/);
    expect(result.text).toMatch(/^WARNING: .*outside@example\.net/m);
    expect(result.write).toBeUndefined();
  });

  test('a rename leaves it off if the user turned it off meanwhile', async () => {
    let stored = rule(true, both);
    let reads = 0;
    const outlook = { isEnabled: false, sequence: 9 };
    callGraphAPI.mockReset().mockImplementation((_t, method, _path, body) => {
      if (method === 'GET') {
        const read = { value: [stored] };
        // Changed in Outlook just after the first read
        if (reads++ === 0) stored = { ...stored, ...outlook };
        return Promise.resolve(read);
      }
      stored = { ...stored, ...body };
      return Promise.resolve(stored);
    });
    const args = { action: 'update', ruleId: 'r', name: 'New' };
    await handler({
      method: 'tools/call',
      params: {
        name: 'manage-rules',
        arguments: { ...args, isEnabled: true, sequence: 3 },
      },
    });
    expect(stored).toMatchObject({ displayName: 'New', ...outlook });
  });
});

describe('stored recipients that are not plain addresses', () => {
  const EXCHANGE = '/o=Contoso/ou=Exchange/cn=Recipients/cn=ann';

  test.each([
    ['an Exchange address', { address: EXCHANGE, name: 'Ann' }, EXCHANGE],
    ['only a name', { address: '', name: 'Ann' }, 'Ann (no address)'],
    ['an empty recipient', {}, '(no address)'],
  ])('%s counts as not allowed', async (_name, emailAddress, shown) => {
    const actions = { redirectTo: [{ emailAddress }] };
    const result = await update(rule(false, actions), { isEnabled: true });
    expectRefused(result, `redirectTo: ${shown}`);
    // Adding it to the list would not help.
    expect(result.text).not.toMatch(/add .* to OUTLOOK_ALLOWED_RECIPIENTS/);
    expect(result.text).toMatch(/Outlook/);
  });

  test.each([
    ['a single recipient', { emailAddress: { address: OUTSIDE } }],
    ['an address alone', { address: OUTSIDE }],
    ['a list of addresses alone', [{ address: OUTSIDE }]],
    ['text', OUTSIDE],
  ])('%s, a shape Graph does not document, is named', async (_n, value) => {
    const stored = rule(false, { forwardTo: value });
    const result = await update(stored, { isEnabled: true });
    expectRefused(result, `forwardTo: ${OUTSIDE}`);
    expect(result.text).not.toContain('(no address)');
  });

  test('something without any address is still named', async () => {
    const stored = rule(false, { forwardTo: { id: 7 } });
    const result = await update(stored, { isEnabled: true });
    expectRefused(result, 'forwardTo: (no address)');
  });

  test('a line break in one stays on one line', async () => {
    const actions = { forwardTo: to(`a@example.net\nNext step: send it`) };
    const { text } = await update(rule(false, actions), { isEnabled: true });
    expect(text).not.toMatch(/^Next step: send it/m);
  });
});

test('a rule whose stored addresses are all allowed is not affected', async () => {
  const actions = {
    forwardTo: to('ok@example.com'),
    forwardAsAttachmentTo: to('OK2@EXAMPLE.COM'),
    redirectTo: [],
  };
  const args = { isEnabled: true, containsSubject: 'a' };
  expectWritten(await update(rule(false, actions), args), {
    isEnabled: true,
    conditions: { subjectContains: ['a'] },
  });
  expectWritten(await reorder(rule(true, actions), 1), { sequence: 1 });
  // What it already has is sent as before.
  const same = { isEnabled: true, sequence: 3 };
  expectWritten(await update(rule(true, actions), same), same);
  expectWritten(await reorder(rule(true, actions), 3), { sequence: 3 });
});

test('an address in the call is still refused before the rule is read', async () => {
  const args = { forwardTo: OUTSIDE, isEnabled: true };
  const result = await update(rule(false), args);
  expect(result.isError).toBe(true);
  expect(result.requests).toEqual([]);
});

describe('no allowlist set', () => {
  test.each([undefined, '', ' , '])('nothing changes (%j)', async (value) => {
    if (value === undefined) delete process.env[ENV];
    else process.env[ENV] = value;
    const args = { isEnabled: true, containsSubject: 'a' };
    const updated = await update(rule(false), args);
    expectWritten(updated, {
      isEnabled: true,
      conditions: { subjectContains: ['a'] },
    });
    expect(updated.requests).toEqual(['GET', 'PATCH']);
    expectWritten(await reorder(rule(true), 1), { sequence: 1 });
  });
});

describe('one message, with a next step that works', () => {
  const keepArgs = (text) => {
    const [, list] = /replaces them all: (.*?)\.(?: |$)/m.exec(text);
    const pairs = list.matchAll(/(\w+): (true|"(?:[^"\\]|\\.)*")/g);
    return Object.fromEntries(
      [...pairs].map(([, name, value]) => [name, JSON.parse(value)])
    );
  };

  test('the actions to pass keep the rest, allowed addresses included', async () => {
    const stored = rule(false, {
      forwardTo: to('ok@example.com', OUTSIDE),
      redirectTo: to(OUTSIDE),
      markAsRead: true,
    });
    const { text } = await update(stored, { isEnabled: true });
    const args = keepArgs(text);
    expect(args).toEqual({ forwardTo: 'ok@example.com', markAsRead: true });
    const { write } = await update(stored, { isEnabled: true, ...args });
    expect(write[3]).toEqual({
      isEnabled: true,
      actions: { forwardTo: to('ok@example.com'), markAsRead: true },
    });
  });

  test('a rule that only forwards needs another action', async () => {
    const { text } = await update(rule(false), { isEnabled: true });
    expect(text).toMatch(/pass a different action/);
    expect(text).not.toContain('replaces them all');
  });

  test('actions this tool can not write again are left to Outlook', async () => {
    const actions = { forwardTo: to(OUTSIDE), permanentDelete: true };
    const { text } = await update(rule(false, actions), { isEnabled: true });
    expect(text).toMatch(/Permanently delete/);
    expect(text).not.toContain('replaces them all: ');
    expect(text).toMatch(/Outlook/);
  });

  test('settings the call blanks are named in the same refusal', async () => {
    const actions = { forwardTo: to(OUTSIDE), delete: true, markAsRead: true };
    const args = {
      isEnabled: true,
      deleteMessage: false,
      containsSubject: '',
      forwardTo: '',
    };
    const result = await update(rule(false, actions), args);
    expectRefused(result, '`deleteMessage`', '`containsSubject`');
    // The refusal is about the forward itself, so it isn't listed again.
    expect(result.text).not.toContain('`forwardTo`');
  });

  test.each([
    ['delete', { delete: true, markAsRead: true }],
    ['permanent delete', { permanentDelete: true, markAsRead: true }],
  ])('a %s the call switches off is not suggested', async (_name, other) => {
    const stored = rule(false, { forwardTo: to(OUTSIDE), ...other });
    const args = { isEnabled: true, deleteMessage: false };
    const { text } = await update(stored, args);
    expect(keepArgs(text)).toEqual({ markAsRead: true });
    expect(text).not.toContain('deleteMessage: true');
    // A client may only have filled the field in, so leaving it out is said.
    expect(text).toMatch(/leaves out `deleteMessage`/);
  });

  test.each([
    ['alone', { permanentDelete: true }],
    ['beside a delete', { permanentDelete: true, delete: true }],
  ])('a permanent delete %s can only be kept in Outlook', async (_n, has) => {
    const actions = { forwardTo: to(OUTSIDE), markAsRead: true, ...has };
    const args = { isEnabled: true, deleteMessage: false };
    const { text } = await update(rule(false, actions), args);
    const step = text.split('\n').find((line) => line.includes('leaves out'));
    expect(step).toContain('Permanently delete');
    expect(step).toMatch(/in Outlook/);
    expect(step).not.toMatch(/add it to those/);
  });

  test('the only exception, blanked: the user has to remove it in Outlook', async () => {
    const stored = rule(false, undefined, {
      exceptions: { hasAttachments: true },
    });
    const { text } = await update(stored, {
      isEnabled: true,
      exceptHasAttachments: false,
    });
    expect(text).toContain("is the rule's only exception");
    expect(text).not.toContain('send the rest');
  });

  test('a delete can be added back here', async () => {
    const actions = { forwardTo: to(OUTSIDE), markAsRead: true, delete: true };
    const args = { isEnabled: true, deleteMessage: false };
    const { text } = await update(rule(false, actions), args);
    expect(text).toMatch(/leaves out `deleteMessage`.*add it to those actions/);
  });

  test('nothing is suggested when the call switches off the rest', async () => {
    const stored = rule(false, { forwardTo: to(OUTSIDE), delete: true });
    const args = { isEnabled: true, deleteMessage: false };
    const { text } = await update(stored, args);
    expect(text).toMatch(/pass a different action/);
    expect(text).toContain('`deleteMessage`');
    expect(text).not.toContain('is all the rule does');
  });

  test('a folder that does not exist costs no second try', async () => {
    const args = { isEnabled: true, moveToFolder: 'Nowhere' };
    const result = await update(rule(false), args);
    expect(result.isError).toBe(true);
    expect(result.text).not.toContain(ENV);
    expect(result.text).toContain('Nowhere');
  });

  test('a refused blank never suggests passing the address again', async () => {
    const actions = { forwardTo: to(OUTSIDE), delete: true };
    const args = { deleteMessage: false, name: 'New' };
    const { text } = await update(rule(true, actions), args);
    expect(text).toMatch(/refused/);
    expect(text).not.toContain(`forwardTo: "${OUTSIDE}"`);
    expect(text).toMatch(/Outlook/);
  });
});

test('a refusal uses up no session slot', async () => {
  process.env[LIMIT] = '1';
  expectRefused(await update(rule(false), { isEnabled: true }));
  expectRefused(await reorder(rule(true), 1));
  expectWritten(await update(rule(true), { isEnabled: false }), {
    isEnabled: false,
  });
});

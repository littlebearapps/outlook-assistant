// manage-rules (#423): a condition or exception parameter that parses to
// nothing (",", " , ", an invalid importance or sensitivity) used to be
// dropped, and the rule was saved without it. With every condition dropped
// the rule had `conditions: {}`, which Exchange applies to every incoming
// message. create and update now refuse before sign-in or any Graph
// request, dry runs included.

jest.mock('../../utils/graph-api');
jest.mock('../../auth', () => ({ ensureAuthenticated: jest.fn() }));
jest.mock('../../folder/resolve', () => ({
  ...jest.requireActual('../../folder/resolve'),
  resolveFolder: jest.fn(),
}));

const {
  buildConditions,
  buildExceptions,
  checkRuleValues,
} = require('../../rules/rule-builder');

const existingRule = {
  id: 'rule-1',
  displayName: 'Move newsletters',
  isEnabled: true,
  sequence: 1,
  conditions: {
    fromAddresses: [{ emailAddress: { address: 'news@example.com' } }],
  },
  actions: { markAsRead: true },
};

// Every condition parameter with a value that parses to nothing.
const EMPTY_CONDITIONS = [
  ['fromAddresses', ','],
  ['fromAddresses', ' , ,'],
  ['sentToAddresses', ','],
  ['containsSubject', ' , '],
  ['bodyContains', ','],
  ['bodyOrSubjectContains', ' ,'],
  ['senderContains', ', '],
  ['recipientContains', ',,,'],
  ['importance', 'urgent'],
  ['sensitivity', 'top-secret'],
];

const EMPTY_EXCEPTIONS = [
  ['exceptFromAddresses', ','],
  ['exceptSubjectContains', ' , '],
  ['exceptSenderContains', ','],
  ['exceptBodyContains', ', ,'],
];

let callGraphAPI;
let ensureAuthenticated;
let handleCreateRule;
let handleUpdateRule;

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  jest.resetModules();
  mockSinglePage();
  ({ callGraphAPI } = require('../../utils/graph-api'));
  ({ ensureAuthenticated } = require('../../auth'));
  ensureAuthenticated.mockResolvedValue('test_token');
  callGraphAPI.mockImplementation((_token, method) => {
    if (method === 'GET') return Promise.resolve({ value: [existingRule] });
    return Promise.resolve({ id: 'rule-new', sequence: 100 });
  });
  handleCreateRule = require('../../rules/create');
  handleUpdateRule = require('../../rules/update');
});

function writes() {
  return callGraphAPI.mock.calls.filter(([, method]) => method !== 'GET');
}

describe('buildConditions / buildExceptions (#423)', () => {
  test.each(EMPTY_CONDITIONS)(
    '%s=%j gives no condition and is reported as dropped',
    (param, value) => {
      const { conditions, dropped } = buildConditions({ [param]: value });
      expect(conditions).toEqual({});
      expect(dropped).toEqual([param]);
    }
  );

  test.each(EMPTY_EXCEPTIONS)(
    '%s=%j gives no exception and is reported as dropped',
    (param, value) => {
      const { exceptions, dropped } = buildExceptions({ [param]: value });
      expect(exceptions).toEqual({});
      expect(dropped).toEqual([param]);
    }
  );

  test('never emits an empty list', () => {
    const { conditions } = buildConditions({
      containsSubject: ' , ',
      bodyContains: 'invoice',
    });
    expect(conditions).toEqual({ bodyContains: ['invoice'] });
  });

  test('valid values drop nothing', () => {
    const args = {
      fromAddresses: 'a@example.com, b@example.com',
      containsSubject: 'invoice',
      importance: 'high',
      sensitivity: 'private',
      hasAttachments: true,
      exceptSubjectContains: 'urgent',
    };
    expect(buildConditions(args).dropped).toEqual([]);
    expect(buildExceptions(args).dropped).toEqual([]);
    expect(checkRuleValues(args)).toBeNull();
  });

  test('parameters left out drop nothing', () => {
    expect(checkRuleValues({ name: 'x', markAsRead: true })).toBeNull();
  });
});

describe('manage-rules create refuses a dropped condition (#423)', () => {
  test.each(EMPTY_CONDITIONS)(
    '%s=%j as the only condition: refused, nothing sent',
    async (param, value) => {
      const result = await handleCreateRule({
        name: 'x',
        [param]: value,
        deleteMessage: true,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Rule refused');
      expect(result.content[0].text).toContain(`\`${param}\``);
      expect(result.content[0].text).toContain('Nothing was created');
      expect(result.content[0].text).toContain('Next step:');
      expect(ensureAuthenticated).not.toHaveBeenCalled();
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );

  test.each(EMPTY_CONDITIONS)(
    '%s=%j beside a valid condition: still refused (the rule would be wider)',
    async (param, value) => {
      const other =
        param === 'bodyContains'
          ? { containsSubject: 'invoice' }
          : { bodyContains: 'invoice' };
      const result = await handleCreateRule({
        name: 'x',
        ...other,
        [param]: value,
        markAsRead: true,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(`\`${param}\``);
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );

  test.each(EMPTY_EXCEPTIONS)(
    '%s=%j: refused (the exception would be lost)',
    async (param, value) => {
      const result = await handleCreateRule({
        name: 'x',
        fromAddresses: 'a@example.com',
        [param]: value,
        deleteMessage: true,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(`\`${param}\``);
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );

  test('a dry run is refused too, and says so', async () => {
    const result = await handleCreateRule({
      name: 'x',
      fromAddresses: ',',
      deleteMessage: true,
      dryRun: true,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('DRY RUN — rule would be refused');
    expect(result.content[0].text).not.toContain('Rule preview');
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('an invalid importance names the valid values', async () => {
    const result = await handleCreateRule({
      name: 'x',
      importance: 'urgent',
      deleteMessage: true,
    });

    expect(result.content[0].text).toContain('Invalid importance "urgent"');
    expect(result.content[0].text).toContain('low, normal, high');
  });

  test('several dropped parameters are all named', async () => {
    const result = await handleCreateRule({
      name: 'x',
      fromAddresses: ',',
      containsSubject: ' , ',
      exceptBodyContains: ',',
      deleteMessage: true,
    });

    const text = result.content[0].text;
    expect(text).toContain('`containsSubject`');
    expect(text).toContain('`fromAddresses`');
    expect(text).toContain('`exceptBodyContains`');
    expect(text).toContain('have no usable value');
  });

  test('a valid rule is still created, with its conditions', async () => {
    const result = await handleCreateRule({
      name: 'x',
      fromAddresses: 'a@example.com',
      containsSubject: 'invoice, receipt',
      markAsRead: true,
    });

    expect(result.isError).toBeUndefined();
    const [post] = writes();
    expect(post[1]).toBe('POST');
    expect(post[3].conditions).toEqual({
      fromAddresses: [{ emailAddress: { address: 'a@example.com' } }],
      subjectContains: ['invoice', 'receipt'],
    });
  });
});

describe('manage-rules update refuses a dropped condition (#423)', () => {
  test.each([...EMPTY_CONDITIONS, ...EMPTY_EXCEPTIONS])(
    '%s=%j: refused before any request',
    async (param, value) => {
      const result = await handleUpdateRule({
        ruleId: 'rule-1',
        [param]: value,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Rule update refused');
      expect(result.content[0].text).toContain(`\`${param}\``);
      expect(result.content[0].text).toContain('Nothing was changed');
      expect(ensureAuthenticated).not.toHaveBeenCalled();
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );

  test('a valid condition beside a dropped one does not replace the conditions', async () => {
    const result = await handleUpdateRule({
      ruleId: 'rule-1',
      containsSubject: 'invoice',
      importance: 'urgent',
    });

    expect(result.isError).toBe(true);
    expect(writes()).toHaveLength(0);
  });

  test('a dry run is refused too', async () => {
    const result = await handleUpdateRule({
      ruleId: 'rule-1',
      fromAddresses: ' , ',
      dryRun: true,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      'DRY RUN — rule update would be refused'
    );
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('an update never PATCHes empty conditions', async () => {
    await handleUpdateRule({ ruleId: 'rule-1', isEnabled: false });
    await handleUpdateRule({ ruleId: 'rule-1', containsSubject: 'invoice' });

    const patches = writes().map(([, , , body]) => body);
    expect(patches).toHaveLength(2);
    expect(patches[0]).toEqual({ isEnabled: false });
    expect(patches[1].conditions).toEqual({ subjectContains: ['invoice'] });
  });
});

// Review of #423: the same gap on the action side. An empty category or
// address list was sent as `assignCategories: []` or left the rule with
// `actions: {}`; on update it replaced the rule's whole action set.
const EMPTY_ACTIONS = [
  ['assignCategories', ','],
  ['assignCategories', ' , '],
  ['forwardTo', ','],
  ['redirectTo', ' ,'],
  ['markImportance', 'urgent'],
];

describe('manage-rules refuses an action with no usable value (#423)', () => {
  test.each(EMPTY_ACTIONS)(
    'create with %s=%j as the only action: refused, nothing sent',
    async (param, value) => {
      const result = await handleCreateRule({
        name: 'x',
        fromAddresses: 'a@example.com',
        [param]: value,
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('Rule refused');
      expect(result.content[0].text).toContain(`\`${param}\``);
      expect(result.content[0].text).toContain('Next step:');
      expect(ensureAuthenticated).not.toHaveBeenCalled();
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );

  test.each(EMPTY_ACTIONS)(
    'create with %s=%j beside a valid action: still refused',
    async (param, value) => {
      const result = await handleCreateRule({
        name: 'x',
        fromAddresses: 'a@example.com',
        markAsRead: true,
        [param]: value,
      });

      expect(result.isError).toBe(true);
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );

  test.each(EMPTY_ACTIONS)(
    'update with %s=%j: refused, the existing actions are not replaced',
    async (param, value) => {
      const result = await handleUpdateRule({
        ruleId: 'rule-1',
        [param]: value,
        dryRun: param === 'forwardTo',
      });

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('ule update');
      expect(result.content[0].text).toContain('actions are replaced whole');
      expect(result.content[0].text).toContain('Nothing was changed');
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );

  test('buildActions never emits an empty category list', async () => {
    const { buildActions } = require('../../rules/rule-builder');
    const { actions } = await buildActions(
      { assignCategories: ' , ', markAsRead: true },
      'token'
    );
    expect(actions).toEqual({ markAsRead: true });
  });

  test('valid categories and a trailing comma still work', async () => {
    const result = await handleCreateRule({
      name: 'x',
      fromAddresses: 'a@example.com,',
      assignCategories: 'Red, Blue,',
    });

    expect(result.isError).toBeUndefined();
    const [post] = writes();
    expect(post[3].actions).toEqual({ assignCategories: ['Red', 'Blue'] });
    expect(post[3].conditions).toEqual({
      fromAddresses: [{ emailAddress: { address: 'a@example.com' } }],
    });
  });

  test('conditions and actions dropped together give both reasons', async () => {
    const result = await handleCreateRule({
      name: 'x',
      fromAddresses: ',',
      assignCategories: ',',
    });

    const text = result.content[0].text;
    expect(text).toContain('matches every incoming message');
    expect(text).toContain('would not do what was asked');
  });
});

describe('manage-rules update dry run says exceptions are replaced', () => {
  test('the preview carries the note; the real update leaves it out', async () => {
    const preview = await handleUpdateRule({
      ruleId: 'rule-1',
      exceptSubjectContains: 'urgent',
      dryRun: true,
    });
    expect(preview.content[0].text).toContain(
      'Exceptions replaced (not merged).'
    );

    const real = await handleUpdateRule({
      ruleId: 'rule-1',
      exceptSubjectContains: 'urgent',
    });
    expect(real.isError).toBeUndefined();
    expect(real.content[0].text).not.toContain('Exceptions replaced');
  });
});

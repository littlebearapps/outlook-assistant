/**
 * What `manage-rules` shows of a rule (#534): the detailed list, both dry
 * runs and the reply after a write share one formatter, so none can leave out
 * a setting the others show. A rule made in Outlook can hold settings this
 * server can't write, forwarding and permanent delete among them.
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
const to = (...addresses) =>
  addresses.map((address) => ({ emailAddress: { address, name: address } }));

/** Every documented messageRulePredicates property: a value, and its words. */
const PREDICATES = {
  bodyContains: [['alpha'], /body contains.*"alpha"/i],
  bodyOrSubjectContains: [['bravo'], /body\/subject contains.*"bravo"/i],
  categories: [['Charlie'], /categor.*Charlie/i],
  fromAddresses: [to('delta@example.com'), /from: delta@example\.com/i],
  hasAttachments: [true, /has attachment/i],
  headerContains: [['X-Echo'], /header contains.*"X-Echo"/i],
  importance: ['high', /importance: high/i],
  isApprovalRequest: [true, /approval request/i],
  isAutomaticForward: [true, /automatic forward/i],
  isAutomaticReply: [true, /automatic reply/i],
  isEncrypted: [true, /encrypted/i],
  isMeetingRequest: [true, /meeting request/i],
  isMeetingResponse: [true, /meeting response/i],
  isNonDeliveryReport: [true, /non-delivery report/i],
  isPermissionControlled: [true, /permission.controlled/i],
  isReadReceipt: [true, /read receipt/i],
  isSigned: [true, /signed/i],
  isVoicemail: [true, /voicemail/i],
  messageActionFlag: ['followUp', /flag.*followUp/i],
  notSentToMe: [true, /not sent to me/i],
  recipientContains: [['foxtrot'], /recipient contains.*"foxtrot"/i],
  senderContains: [['golf'], /sender contains.*"golf"/i],
  sensitivity: ['private', /sensitivity: private/i],
  sentCcMe: [true, /I am in CC/i],
  sentOnlyToMe: [true, /sent only to me/i],
  sentToAddresses: [to('hotel@example.com'), /sent to: hotel@example\.com/i],
  sentToMe: [true, /sent to me(?! or)/i],
  sentToOrCcMe: [true, /sent to me or CC/i],
  subjectContains: [['india'], /subject contains.*"india"/i],
  withinSizeRange: [{ minimumSize: 5, maximumSize: 70 }, /size: 5–70 KB/i],
};

/** Every documented messageRuleActions property. */
const ACTIONS = {
  assignCategories: [['Juliet'], /assign categories: Juliet/i],
  copyToFolder: ['folder-copy', /copy to folder.*folder-copy/i],
  delete: [true, /delete \(move to Deleted Items\)/i],
  forwardAsAttachmentTo: [
    to('kilo@example.com'),
    /forward as attachment to: kilo@example\.com/i,
  ],
  forwardTo: [to('lima@example.com'), /forward to: lima@example\.com/i],
  markAsRead: [true, /mark as read/i],
  markImportance: ['low', /mark importance: low/i],
  moveToFolder: ['folder-move', /move to folder.*folder-move/i],
  permanentDelete: [true, /permanently delete/i],
  redirectTo: [to('mike@example.com'), /redirect to: mike@example\.com/i],
  stopProcessingRules: [true, /stop processing rules/i],
};

const valuesOf = (table) =>
  Object.fromEntries(Object.entries(table).map(([k, [value]]) => [k, value]));

const RULE = {
  id: 'r',
  displayName: 'R',
  sequence: 1,
  isEnabled: false,
  hasError: false,
  isReadOnly: false,
};
const FULL = {
  ...RULE,
  conditions: valuesOf(PREDICATES),
  actions: valuesOf(ACTIONS),
  exceptions: valuesOf(PREDICATES),
};

/** Runs one call; Graph holds `rule` and answers a write with the result. */
async function run(rule, args, reply = (body) => ({ ...rule, ...body })) {
  callGraphAPI.mockReset().mockImplementation((_token, method, path, body) => {
    if (method !== 'GET') return Promise.resolve(reply(body));
    if (path.endsWith('messageRules')) {
      return Promise.resolve({ value: [rule] });
    }
    if (path.endsWith('/mailFolders')) return Promise.resolve({ value: [] });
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
const list = (rule) => run(rule, { action: 'list', includeDetails: true });
const update = (rule, args, reply) =>
  run(rule, { action: 'update', ruleId: 'r', ...args }, reply);
const preview = (rule, args = { isEnabled: true }) =>
  update(rule, { ...args, dryRun: true });

/** The part of a line after its label, wherever that section is. */
const section = (text, label) =>
  text
    .split('\n')
    .filter((line) => line.trim().startsWith(label))
    .join('\n');
const halves = (text) => {
  const [before, after] = text.split('AFTER UPDATE:');
  return { before, after };
};

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  mockSinglePage();
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('every documented setting is shown (#534)', () => {
  const CASES = [
    ...Object.entries(PREDICATES).map(([k, [, words]]) => [
      ...['Conditions', k, words],
    ]),
    ...Object.entries(ACTIONS).map(([k, [, words]]) => ['Actions', k, words]),
    ...Object.entries(PREDICATES).map(([k, [, words]]) => [
      ...['Exceptions', k, words],
    ]),
  ];

  test.each(CASES)('%s: %s', async (label, key, words) => {
    const name = label.toLowerCase();
    const only = { ...RULE, [name]: { [key]: FULL[name][key] } };
    const listed = section((await list(only)).text, label);
    expect(listed).toMatch(words);
    const { text, requests } = await preview(only);
    const { before, after } = halves(text);
    expect(section(before, label)).toMatch(words);
    expect(section(after, label)).toMatch(words);
    expect(text).not.toMatch(/not described here/i);
    expect(requests).toEqual(['GET']);
  });

  test('a rule with all of them shows all of them', async () => {
    const texts = [
      (await list(FULL)).text,
      halves((await preview(FULL)).text).after,
    ];
    for (const text of texts) {
      for (const [table, label] of [
        [PREDICATES, 'Conditions'],
        [ACTIONS, 'Actions'],
        [PREDICATES, 'Exceptions'],
      ]) {
        for (const [, words] of Object.values(table)) {
          expect(section(text, label)).toMatch(words);
        }
      }
    }
  });
});

describe('a setting with no words of its own is named (#534)', () => {
  test.each(['conditions', 'actions', 'exceptions'])('%s', async (name) => {
    const rule = {
      ...RULE,
      [name]: { newGraphThing: true, unusedThing: false, emptyThing: [] },
    };
    for (const { text } of [await list(rule), await preview(rule)]) {
      expect(text).toMatch(/not described here:.*newGraphThing/i);
      expect(text).not.toMatch(/unusedThing|emptyThing/);
    }
  });

  test('a known setting in a shape we do not know is named too', async () => {
    const rule = { ...RULE, actions: { forwardTo: { address: 'x' } } };
    expect((await list(rule)).text).toMatch(/not described here:.*forwardTo/i);
  });

  test('settings that are off or empty are not shown as set', async () => {
    const rule = {
      ...RULE,
      conditions: { subjectContains: ['x'], hasAttachments: false },
      actions: { markAsRead: true, delete: false, forwardTo: [] },
      exceptions: null,
    };
    const { text } = await list(rule);
    expect(text).not.toMatch(/attachment|delete|forward|not described/i);
  });
});

describe('sending mail on and deleting it for good stand out (#534)', () => {
  const DANGER = [
    [
      'forwardAsAttachmentTo',
      to('someone@example.com'),
      /someone@example\.com/,
    ],
    ['forwardTo', to('someone@example.com'), /someone@example\.com/],
    ['redirectTo', to('someone@example.com'), /someone@example\.com/],
    ['permanentDelete', true, /permanently delete/i],
  ];

  test.each(DANGER)(
    '%s the rule has is warned of',
    async (key, value, says) => {
      const rule = { ...RULE, actions: { [key]: value, markAsRead: true } };
      const { text } = await preview(rule);
      // Before either half, so a long rule can't bury it.
      const [top] = text.split('CURRENT:');
      expect(top).toMatch(/WARNING/);
      expect(top).toMatch(says);
      expect(top).toMatch(/already/i);
    }
  );

  test('a create preview warns of its own forward', async () => {
    const { text } = await run(RULE, {
      ...{ action: 'create', name: 'New', containsSubject: 'x' },
      ...{ forwardTo: 'someone@example.com', dryRun: true },
    });
    expect(text.split('Name: New')[0]).toMatch(/WARNING.*someone@example\.com/);
  });

  test('a rule that does neither has no such warning', async () => {
    const rule = { ...RULE, actions: { markAsRead: true } };
    expect((await preview(rule)).text).not.toMatch(/WARNING/);
  });

  test('a real update shows what the rule now does', async () => {
    const actions = { forwardAsAttachmentTo: to('someone@example.com') };
    const { text, requests } = await update(
      { ...RULE, actions },
      { isEnabled: true }
    );
    expect(text).toMatch(/^Successfully updated rule "R"/);
    expect(text).toMatch(/forward as attachment to: someone@example\.com/i);
    expect(requests).toEqual(['GET', 'PATCH']);
  });
});

describe('what an update removes (#534)', () => {
  const rule = {
    ...RULE,
    conditions: { subjectContains: ['old'], isSigned: true },
    actions: {
      forwardAsAttachmentTo: to('someone@example.com'),
      markAsRead: true,
    },
    exceptions: { isMeetingRequest: true },
  };
  const removed = (text) =>
    text
      .split('\n')
      .filter((line) => /remove/i.test(line))
      .join('\n');

  test.each([
    ['dry run', true],
    ['real update', false],
  ])('%s: replaced actions name the lost forward', async (_name, dryRun) => {
    const { text } = await update(rule, { markAsRead: true, dryRun });
    expect(removed(text)).toMatch(
      /forward as attachment to: someone@example\.com/i
    );
    expect(removed(text)).toMatch(/can't (add|put)/i);
    expect(removed(text)).not.toMatch(/signed|meeting request|mark as read/i);
  });

  test.each([
    ['containsSubject', 'new', /signed/i],
    ['exceptSubjectContains', 'new', /meeting request/i],
  ])('replacing with %s names what goes', async (param, value, lost) => {
    const { text } = await preview(rule, { [param]: value });
    expect(removed(text)).toMatch(lost);
    expect(removed(text)).not.toMatch(/forward/i);
  });

  test('a setting Graph kept is not reported as removed', async () => {
    const kept = (body) => ({
      ...rule,
      actions: { ...rule.actions, ...body.actions },
    });
    const { text } = await update(rule, { markAsRead: true }, kept);
    expect(removed(text)).toBe('');
    expect(text).toMatch(/forward as attachment to: someone@example\.com/i);
  });
});

describe('the reply after a write (#534)', () => {
  const create = {
    ...{ action: 'create', name: 'New', containsSubject: 'x' },
    ...{ deleteMessage: true, sequence: 5 },
  };

  test('a create shows an action Exchange added by itself', async () => {
    const reply = (body) => ({
      ...{ id: 'new', ...body },
      actions: { ...body.actions, stopProcessingRules: true },
    });
    const { text, requests } = await run(RULE, create, reply);
    expect(text).toMatch(/The rule now:/);
    expect(section(text, 'Actions')).toMatch(/stop processing rules/i);
    expect(requests).toEqual(['POST', 'GET']);
  });

  test('says when it shows what was sent, not what is stored', async () => {
    const { text } = await run(RULE, create, () => ({ id: 'new' }));
    expect(text).toMatch(/The rule as sent \(.*didn't show it\):/);
    expect(section(text, 'Actions')).toMatch(/Delete \(move/);
  });

  test('a section Graph left out is gone, not kept from before', async () => {
    const rule = {
      ...RULE,
      actions: { markAsRead: true },
      exceptions: { hasAttachments: true },
    };
    const reply = () => ({ ...RULE, actions: { markAsRead: true } });
    const { text } = await update(rule, { isEnabled: false }, reply);
    expect(text).toMatch(
      /Removed from the rule's exceptions: Has attachment$/m
    );
    expect(section(text, 'Exceptions')).toBe('');
  });
});

test('only settings this server can write may be added back (#534)', async () => {
  const { sent } = await run(RULE, {
    ...{ action: 'create', name: 'New', sequence: 5 },
    ...{ fromAddresses: 'a@b.co', sentToAddresses: 'a@b.co' },
    ...{ containsSubject: 'x', bodyContains: 'x', bodyOrSubjectContains: 'x' },
    ...{ senderContains: 'x', recipientContains: 'x', hasAttachments: true },
    ...{ sentToMe: true, sentOnlyToMe: true, sentCcMe: true },
    ...{ isAutomaticReply: true, importance: 'high', sensitivity: 'private' },
    ...{ moveToFolder: 'archive', copyToFolder: 'archive', markAsRead: true },
    ...{ markImportance: 'low', forwardTo: 'a@b.co', redirectTo: 'a@b.co' },
    ...{ assignCategories: 'x', stopProcessingRules: true },
    ...{ deleteMessage: true, exceptFromAddresses: 'a@b.co' },
    ...{ exceptSubjectContains: 'x', exceptSenderContains: 'x' },
    ...{ exceptBodyContains: 'x', exceptHasAttachments: true },
  });
  const bare = () => ({ ...RULE, actions: { newGraphThing: true } });
  const { text } = await update(FULL, { isEnabled: true }, bare);
  const lost = "(this tool can't add it back)";
  for (const name of ['conditions', 'actions', 'exceptions']) {
    const [line] = text
      .split('\n')
      .filter((l) => l.startsWith(`Removed from the rule's ${name}: `));
    const parts = line.split(': ').slice(1).join(': ').split('; ');
    const canWrite = Object.keys(sent[name]).length;
    expect(parts).toHaveLength(Object.keys(FULL[name]).length);
    expect(parts.filter((part) => !part.endsWith(lost))).toHaveLength(canWrite);
    for (const key of Object.keys(sent[name])) {
      const words = (name === 'actions' ? ACTIONS : PREDICATES)[key][1];
      const mine = parts.filter((part) => words.test(part));
      expect(mine.some((part) => !part.endsWith(lost))).toBe(true);
    }
  }
});

describe('the rest of the rule (#534)', () => {
  test.each([
    ['isReadOnly', /read-only/i],
    ['hasError', /error/i],
  ])('%s is shown', async (flag, says) => {
    const rule = { ...RULE, [flag]: true, actions: { markAsRead: true } };
    expect((await run(rule, { action: 'list' })).text).toMatch(says);
    expect((await list(rule)).text).toMatch(says);
    expect((await preview(rule)).text).toMatch(says);
    const plain = { ...RULE, actions: { markAsRead: true } };
    expect((await list(plain)).text).not.toMatch(says);
  });

  test('a target folder the call named is shown by name', async () => {
    const { text, requests } = await preview(RULE, { moveToFolder: 'archive' });
    expect(halves(text).after).toMatch(/move to folder.*Triage/i);
    // The rules, the system folder, and the top-level folders, since the
    // folder isn't called Archive here (#539).
    expect(requests).toEqual(['GET', 'GET', 'GET']);
  });

  test('text from the rule stays on its line', async () => {
    const rule = {
      ...RULE,
      displayName: 'R\nActions: none',
      conditions: { subjectContains: ['a\r\n   Actions: none'] },
      actions: { forwardTo: to('x@example.com\u2028Enabled: maybe') },
    };
    for (const { text } of [
      await list(rule),
      await preview(rule),
      await update(rule, { isEnabled: true }),
    ]) {
      expect(text).not.toMatch(/^\s*(Actions: none|Enabled: maybe)/m);
      expect(text).not.toMatch(/[\r\u2028]/);
    }
  });

  test('a recipient without an address is not shown as blank', async () => {
    const rule = {
      ...RULE,
      actions: { forwardTo: [{ emailAddress: { name: 'Ann' } }, {}] },
    };
    const { text } = await list(rule);
    expect(text).toMatch(/forward to: .*Ann.*,.*no address/i);
  });
});

describe('names and keywords are shown exactly (#534)', () => {
  /** A stored name, and how a list shows it: plain when nothing is hidden. */
  const NAMES = [
    ['Ops Europe', 'Ops Europe'],
    ['Say "hi" to C:\\x', 'Say "hi" to C:\\x'],
    ['Ops\nEurope', '"Ops\\nEurope"'],
    ['Ops  Europe', '"Ops  Europe"'],
    [' PO ', '" PO "'],
    ['" PO "', '"\\" PO \\""'],
    ['Ops\u00a0Europe', '"Ops\\u00a0Europe"'],
    ['Ops\u2028Europe', '"Ops\\u2028Europe"'],
    ['Ops\u200bEurope', '"Ops\\u200bEurope"'],
    ['Ops 👩‍💻', 'Ops 👩‍💻'],
  ];

  test.each(NAMES)('%j', async (displayName, shown) => {
    const rule = { ...RULE, displayName, actions: { markAsRead: true } };
    const inQuotes = shown.startsWith('"')
      ? shown
      : `"${shown.replace(/["\\]/g, '\\$&')}"`;
    expect(JSON.parse(inQuotes)).toBe(displayName);

    const listed = [
      (await run(rule, { action: 'list' })).text,
      (await list(rule)).text,
    ];
    for (const text of listed) {
      expect(text).toContain(`[1] ${shown} (Disabled) - ID \`r\``);
    }
    const dry = (await preview(rule)).text;
    expect(dry).toContain(`Update preview for ${inQuotes} (not applied)`);
    expect(halves(dry).after).toContain(`\nName: ${shown}\n`);
    expect((await update(rule, { name: 'New' })).text).toContain(
      `rule ${inQuotes}: name: ${inQuotes} → "New".`
    );
    const reorder = { action: 'reorder', ruleId: 'r', sequence: 2 };
    const reordered = (await run(rule, reorder)).text;
    expect(reordered).toContain(`rule ${inQuotes} `);
    expect(reordered.split('\n')).toContain(`1: ${shown}`);
    expect((await run(rule, { action: 'delete', ruleId: 'r' })).text).toContain(
      `rule ${inQuotes}.`
    );
  });

  test.each([
    [['PO'], '"PO"'],
    [[' PO '], '" PO "'],
    [['a\tb', 'c  d'], '"a\\tb", "c  d"'],
    [['x", "y'], '"x\\", \\"y"'],
  ])('keywords %j', async (subjectContains, shown) => {
    const rule = { ...RULE, conditions: { subjectContains } };
    const line = `Conditions: Subject contains (any): ${shown}`;
    expect((await list(rule)).text.split('\n')).toContain(`   ${line}`);
    expect(halves((await preview(rule)).text).after.split('\n')).toContain(
      line
    );
  });

  test('a category with a comma does not read as two', async () => {
    const rule = { ...RULE, actions: { assignCategories: ['A, B', 'C'] } };
    expect((await list(rule)).text).toContain('Assign categories: "A, B", C');
  });
});

describe('a rule left disabled is warned of for when it is enabled', () => {
  const rule = {
    ...{ ...RULE, isEnabled: true },
    actions: { permanentDelete: true, forwardTo: to('a@example.com') },
  };

  test.each([
    [{ isEnabled: false }, true],
    [{ name: 'New' }, false],
  ])('%j', async (args, off) => {
    const warned = (await preview(rule, args)).text
      .split('\n')
      .filter((line) => line.startsWith('WARNING'));
    expect(warned).toHaveLength(2);
    for (const line of warned) {
      expect(/^WARNING: when it is enabled, /.test(line)).toBe(off);
    }
  });

  // The notes below the preview can't know whether the stored rule is on.
  test.each([
    ['update', { isEnabled: false }],
    ['update', {}],
    ['create', { isEnabled: false }],
  ])('%s %j: no note says it acts now', async (action, args) => {
    const { text } = await run(
      { ...rule, isEnabled: false },
      {
        ...(action === 'update' ? { ruleId: 'r' } : { name: 'New' }),
        ...{ action, containsSubject: 'x', dryRun: true, ...args },
        ...{ forwardTo: 'a@example.com', redirectTo: 'b@example.com' },
        deleteMessage: true,
      }
    );
    const notes = text.split('\nWarnings:\n')[1].split('\n');
    for (const [verb, whom] of [
      ['forwards', 'a@example.com'],
      ['redirects', 'b@example.com'],
      ['moves', 'Deleted Items'],
    ]) {
      const about = notes.filter((note) => note.includes(whom));
      expect(about).toHaveLength(1);
      expect(about[0]).toMatch(/^- While it is on, this rule /);
      expect(about[0]).toContain(` ${verb} `);
    }
    expect(text).not.toMatch(/this rule will/i);
  });
});

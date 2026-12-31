/**
 * #372: create, update and reorder reported the sequence that was asked
 * for, not the one Exchange stored. Exchange renumbers rules, so the reply
 * reads the rule back from the rule list after the write; Graph's own reply
 * is only a fallback (it may echo the request), and with neither the reply
 * says Exchange may renumber rules.
 */
const handleCreateRule = require('../../rules/create');
const handleUpdateRule = require('../../rules/update');
const { handleEditRuleSequence } = require('../../rules');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const rules = [
  { id: 'r1', displayName: 'First', isEnabled: true, sequence: 1 },
  { id: 'r2', displayName: 'Second', isEnabled: true, sequence: 2 },
];

const createArgs = { containsSubject: 'invoice', markAsRead: true };

/**
 * Fake Graph: the first rule listing returns `before`, the write returns
 * `reply`, every later listing returns `after` (an Error rejects).
 */
function graphWith({ before = rules, reply = {}, after }) {
  let writtenYet = false;
  callGraphAPI.mockImplementation((_t, method) => {
    if (method !== 'GET') {
      writtenYet = true;
      return Promise.resolve(reply);
    }
    if (!writtenYet) return Promise.resolve({ value: before });
    if (after instanceof Error) return Promise.reject(after);
    return Promise.resolve({ value: after });
  });
}

const unavailable = () => new Error('API call failed with status 503');

const methods = () => callGraphAPI.mock.calls.map(([, method]) => method);

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  jest.resetAllMocks();
  mockSinglePage();
  jest.spyOn(console, 'error').mockImplementation();
  ensureAuthenticated.mockResolvedValue('token');
});

afterEach(() => {
  console.error.mockRestore();
});

describe('manage-rules create reports the stored sequence (#372)', () => {
  it('reads the stored number back from the rule list, even when the POST reply echoes the request', async () => {
    graphWith({
      reply: { id: 'new', sequence: 100 }, // echoes the auto value
      after: [...rules, { id: 'new', displayName: 'Auto', sequence: 6 }],
    });

    const result = await handleCreateRule({ name: 'Auto', ...createArgs });
    const text = result.content[0].text;

    expect(callGraphAPI.mock.calls[1][3].sequence).toBe(100);
    expect(text).toContain('with sequence 6.');
    expect(text).not.toMatch(/\b100\b/);
    // One write, then a read-back that is a GET (not a write: #273)
    expect(methods()).toEqual(['GET', 'POST', 'GET']);
  });

  it('says when Exchange stored a different sequence from the one requested', async () => {
    graphWith({
      reply: { id: 'new', sequence: 20 }, // echoes the request
      after: [{ id: 'new', displayName: 'Asked', sequence: 7 }],
    });

    const result = await handleCreateRule({
      name: 'Asked',
      sequence: 20,
      ...createArgs,
    });
    const text = result.content[0].text;

    expect(text).toContain('with sequence 7');
    expect(text).toMatch(/requested 20/);
    expect(text).not.toContain('with sequence 20');
  });

  it("falls back to Graph's reply when the rule list can't be read, and says so", async () => {
    graphWith({ reply: { id: 'new', sequence: 6 }, after: unavailable() });

    const result = await handleCreateRule({ name: 'Auto', ...createArgs });
    const text = result.content[0].text;

    expect(result.isError).toBeFalsy();
    expect(text).toContain('with sequence 6');
    expect(text).toMatch(/Graph's reply/);
    expect(text).toMatch(/Exchange may renumber/);
    expect(text).toMatch(/action=`list`/);
  });

  it('never claims a number when neither the list nor the reply has one', async () => {
    graphWith({ reply: { id: 'new' }, after: unavailable() });

    const result = await handleCreateRule({ name: 'Unknown', ...createArgs });
    const text = result.content[0].text;

    expect(result.isError).toBeFalsy();
    expect(text).toContain('Successfully created rule "Unknown"');
    expect(text).not.toMatch(/with sequence/);
    expect(text).not.toMatch(/\b100\b/);
    expect(text).toMatch(/Exchange may renumber/);
    expect(text).toMatch(/action=`list`/);
  });

  it('dry run says the sequence shown is only the one that will be requested', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: rules });

    const result = await handleCreateRule({
      name: 'Preview',
      dryRun: true,
      ...createArgs,
    });

    expect(result.content[0].text).toMatch(/Exchange may (store|renumber)/);
  });
});

describe('manage-rules reorder reports the stored sequence (#372)', () => {
  it('reports the sequence from the follow-up listing, not the request', async () => {
    graphWith({
      reply: { id: 'r1', sequence: 20 }, // echoes the request
      after: [
        { id: 'r2', displayName: 'Second', sequence: 2 },
        { id: 'r1', displayName: 'First', sequence: 7 },
      ],
    });

    const text = (
      await handleEditRuleSequence({ ruleName: 'First', sequence: 20 })
    ).content[0].text;

    expect(text).not.toMatch(/to 20\b/);
    expect(text).toMatch(/to 7 \(requested 20\b/);
  });

  it("falls back to Graph's reply when the listing fails, and says so", async () => {
    graphWith({ reply: { id: 'r1', sequence: 7 }, after: unavailable() });

    const text = (
      await handleEditRuleSequence({ ruleName: 'First', sequence: 21 })
    ).content[0].text;

    expect(text).not.toMatch(/to 21\b/);
    expect(text).toMatch(/to 7 \(requested 21\b/);
    expect(text).toMatch(/Graph's reply/);
  });

  it('never claims a number when neither the response nor a listing has one', async () => {
    graphWith({ reply: {}, after: unavailable() });

    const result = await handleEditRuleSequence({
      ruleName: 'First',
      sequence: 21,
    });
    const text = result.content[0].text;

    expect(result.isError).toBeFalsy();
    expect(text).not.toMatch(/to 21\b/);
    expect(text).toMatch(/requested 21/);
    expect(text).toMatch(/Exchange may renumber/);
  });
});

describe('manage-rules update reports the stored sequence (#372)', () => {
  it('reads the stored number back from the rule list, even when the PATCH reply echoes the request', async () => {
    graphWith({
      reply: { id: 'r1', sequence: 20 },
      after: [{ ...rules[0], sequence: 7 }, rules[1]],
    });

    const text = (await handleUpdateRule({ ruleName: 'First', sequence: 20 }))
      .content[0].text;

    expect(text).toMatch(/sequence: 1 → 7 \(requested 20\b/);
    expect(text).not.toMatch(/→ 20/);
    expect(methods()).toEqual(['GET', 'PATCH', 'GET']);
  });

  it('keeps the plain before → after when Exchange stored what was asked', async () => {
    graphWith({
      reply: { id: 'r1', sequence: 5 },
      after: [{ ...rules[0], sequence: 5 }, rules[1]],
    });

    const text = (await handleUpdateRule({ ruleName: 'First', sequence: 5 }))
      .content[0].text;

    expect(text).toMatch(/sequence: 1 → 5(?! \()/);
    expect(text).not.toMatch(/Exchange may/);
  });

  it("falls back to Graph's reply when the rule list can't be read, and says so", async () => {
    graphWith({ reply: { id: 'r1', sequence: 7 }, after: unavailable() });

    const text = (await handleUpdateRule({ ruleName: 'First', sequence: 20 }))
      .content[0].text;

    expect(text).toMatch(/sequence: 1 → 7 \(requested 20\b/);
    expect(text).toMatch(/Graph's reply/);
    expect(text).toMatch(/Exchange may renumber/);
  });

  it('never claims a number when neither the list nor the reply has one', async () => {
    graphWith({ reply: {}, after: unavailable() });

    const text = (await handleUpdateRule({ ruleName: 'First', sequence: 20 }))
      .content[0].text;

    expect(text).not.toMatch(/→ 20/);
    expect(text).toMatch(/requested 20/);
    expect(text).toMatch(/Exchange may renumber/);
  });

  // #410: update with a new sequence names the rules Exchange renumbered,
  // as reorder does, from the one read-back it already makes.
  it('names each other rule Exchange renumbered, old to new', async () => {
    graphWith({
      reply: { id: 'r2', sequence: 1 },
      after: [
        { ...rules[1], sequence: 1 },
        { ...rules[0], sequence: 2 },
      ],
    });

    const text = (await handleUpdateRule({ ruleName: 'Second', sequence: 1 }))
      .content[0].text;

    expect(text).toMatch(/sequence: 2 → 1/);
    expect(text).toMatch(/Renumbered by Exchange: "First" 1 → 2\./);
    expect(text).not.toMatch(/"Second" 2 → 1/);
    expect(methods()).toEqual(['GET', 'PATCH', 'GET']);
  });

  it('says no other rule was renumbered when none moved', async () => {
    graphWith({
      reply: { id: 'r2', sequence: 3 },
      after: [rules[0], { ...rules[1], sequence: 3 }],
    });

    const text = (await handleUpdateRule({ ruleName: 'Second', sequence: 3 }))
      .content[0].text;

    expect(text).toMatch(/No other rule was renumbered/);
    expect(text).not.toMatch(/Renumbered by Exchange/);
  });

  it("says other rules may have been renumbered when the list can't be read back", async () => {
    graphWith({ reply: { id: 'r2', sequence: 1 }, after: unavailable() });

    const result = await handleUpdateRule({ ruleName: 'Second', sequence: 1 });
    const text = result.content[0].text;

    expect(result.isError).toBeFalsy();
    expect(text).toMatch(/other rules may have been renumbered/i);
    expect(text).toMatch(/manage-rules.*action=`list`/);
    // One read-back, not a second listing
    expect(methods()).toEqual(['GET', 'PATCH', 'GET']);
  });

  it('adds no renumbering note when the sequence was not changed', async () => {
    graphWith({ reply: { id: 'r1' }, after: rules });

    const text = (
      await handleUpdateRule({ ruleName: 'First', name: 'Renamed' })
    ).content[0].text;

    expect(text).not.toMatch(/renumbered/i);
  });

  it("doesn't read the list back when the sequence wasn't changed", async () => {
    graphWith({ reply: { id: 'r1' }, after: rules });

    await handleUpdateRule({ ruleName: 'First', isEnabled: false });

    expect(methods()).toEqual(['GET', 'PATCH']);
  });

  it('dry run warns that Exchange may store a different sequence', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: rules });

    const text = (
      await handleUpdateRule({ ruleName: 'First', sequence: 20, dryRun: true })
    ).content[0].text;

    expect(text).toMatch(/Exchange may (store|renumber)/);
  });

  it('dry run without a sequence change adds no sequence note', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: rules });

    const text = (
      await handleUpdateRule({
        ruleName: 'First',
        isEnabled: false,
        dryRun: true,
      })
    ).content[0].text;

    expect(text).not.toMatch(/Exchange may/);
  });
});

// #410 follow-up: a failed read-back gave two overlapping notes ("Exchange
// may renumber rules…" and "other rules may have been renumbered…"). One
// clear note now, for update and reorder, with or without a number from
// Graph's reply.
describe('a failed read-back gives one note, not two (#410)', () => {
  const once = (text, pattern) =>
    (text.match(new RegExp(pattern, 'gi')) || []).length;

  it.each([
    ['update', 'a number in the reply', { id: 'r2', sequence: 1 }],
    ['update', 'no number in the reply', {}],
    ['reorder', 'a number in the reply', { id: 'r2', sequence: 1 }],
    ['reorder', 'no number in the reply', {}],
  ])('%s with %s', async (action, _n, reply) => {
    graphWith({ reply, after: unavailable() });

    const handler =
      action === 'update' ? handleUpdateRule : handleEditRuleSequence;
    const result = await handler({ ruleName: 'Second', sequence: 1 });
    const text = result.content[0].text;

    expect(result.isError).toBeFalsy();
    expect(once(text, "couldn't list the rules afterwards")).toBe(1);
    expect(once(text, 'Exchange may renumber')).toBe(1);
    expect(once(text, 'other rules may have been renumbered')).toBe(1);
    expect(once(text, 'action=`list`')).toBe(1);
    expect(text).not.toMatch(/couldn't be read back/);
    if (reply.sequence) expect(text).toMatch(/Graph's reply/);
  });
});

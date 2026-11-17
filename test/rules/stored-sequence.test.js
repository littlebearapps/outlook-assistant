/**
 * #372: create, update and reorder reported the sequence that was asked
 * for, not the one Exchange stored. Exchange renumbers rules, so the reply
 * must use Graph's response (or the follow-up listing) or say it may differ.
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

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation();
  ensureAuthenticated.mockResolvedValue('token');
});

afterEach(() => {
  console.error.mockRestore();
});

describe('manage-rules create reports the stored sequence (#372)', () => {
  it('reports the sequence from the POST response, not the auto value', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: rules }) // existing rules (auto sequence)
      .mockResolvedValueOnce({ id: 'new', sequence: 6 }); // POST

    const result = await handleCreateRule({ name: 'Auto', ...createArgs });
    const text = result.content[0].text;

    // The request asked for 100 (auto), Exchange stored 6.
    expect(callGraphAPI.mock.calls[1][3].sequence).toBe(100);
    expect(text).toContain('with sequence 6');
    expect(text).not.toMatch(/\b100\b/);
  });

  it('says when Exchange stored a different sequence from the one requested', async () => {
    callGraphAPI.mockResolvedValueOnce({ id: 'new', sequence: 7 });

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

  it('never claims a number when the response has no sequence', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: rules })
      .mockResolvedValueOnce({ id: 'new' });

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
    let reads = 0;
    callGraphAPI.mockImplementation((_t, method) => {
      if (method === 'PATCH') return Promise.resolve({});
      reads++;
      return Promise.resolve({
        value:
          reads === 1
            ? rules
            : [
                { id: 'r2', displayName: 'Second', sequence: 2 },
                { id: 'r1', displayName: 'First', sequence: 7 },
              ],
      });
    });

    const text = (
      await handleEditRuleSequence({ ruleName: 'First', sequence: 20 })
    ).content[0].text;

    expect(text).not.toMatch(/to 20\b/);
    expect(text).toMatch(/sequence 7/);
    expect(text).toMatch(/requested 20/);
  });

  it('falls back to the PATCH response when the listing fails', async () => {
    let reads = 0;
    callGraphAPI.mockImplementation((_t, method) => {
      if (method === 'PATCH') {
        return Promise.resolve({ id: 'r1', sequence: 7 });
      }
      reads++;
      return reads === 1
        ? Promise.resolve({ value: rules })
        : Promise.reject(new Error('API call failed with status 503'));
    });

    const text = (
      await handleEditRuleSequence({ ruleName: 'First', sequence: 21 })
    ).content[0].text;

    expect(text).not.toMatch(/to 21\b/);
    expect(text).toMatch(/sequence 7/);
    expect(text).toMatch(/requested 21/);
  });

  it('never claims a number when neither the response nor a listing has one', async () => {
    let reads = 0;
    callGraphAPI.mockImplementation((_t, method) => {
      if (method === 'PATCH') return Promise.resolve({});
      reads++;
      return reads === 1
        ? Promise.resolve({ value: rules })
        : Promise.reject(new Error('API call failed with status 503'));
    });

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
  it('reports the sequence from the PATCH response', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: rules })
      .mockResolvedValueOnce({ id: 'r1', sequence: 7 });

    const text = (await handleUpdateRule({ ruleName: 'First', sequence: 20 }))
      .content[0].text;

    expect(text).toMatch(/sequence: 1 → 7 \(requested 20\b/);
    expect(text).not.toMatch(/→ 20/);
  });

  it('keeps the plain before → after when Exchange stored what was asked', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: rules })
      .mockResolvedValueOnce({ id: 'r1', sequence: 5 });

    const text = (await handleUpdateRule({ ruleName: 'First', sequence: 5 }))
      .content[0].text;

    expect(text).toMatch(/sequence: 1 → 5(?! \()/);
  });

  it('never claims a number when the PATCH response has no sequence', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ value: rules })
      .mockResolvedValueOnce({});

    const text = (await handleUpdateRule({ ruleName: 'First', sequence: 20 }))
      .content[0].text;

    expect(text).not.toMatch(/→ 20/);
    expect(text).toMatch(/requested 20/);
    expect(text).toMatch(/Exchange may renumber/);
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

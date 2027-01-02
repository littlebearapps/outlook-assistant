const { ownError } = require('../../utils/graph-failure');
/** A resolver refusal as `folder/resolve.js` makes it: an own error with its kind. */
const resolverError = (kind, message, options) =>
  Object.assign(ownError(message, options), { stepKind: kind });
const { handleListRules } = require('../../rules/list');
const handleCreateRule = require('../../rules/create');
const handleUpdateRule = require('../../rules/update');
const { handleEditRuleSequence, handleDeleteRule } = require('../../rules');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { resolveFolder } = require('../../folder/resolve');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');
jest.mock('../../folder/resolve', () => ({
  ...jest.requireActual('../../folder/resolve'),
  resolveFolder: jest.fn(),
}));

const mockAccessToken = 'test_token';

const mockRules = [
  {
    id: 'rule-1',
    displayName: 'Move newsletters',
    isEnabled: true,
    sequence: 1,
    conditions: {
      fromAddresses: [{ emailAddress: { address: 'news@example.com' } }],
    },
    actions: {
      moveToFolder: 'folder-123',
      markAsRead: true,
    },
  },
  {
    id: 'rule-2',
    displayName: 'Flag important',
    isEnabled: false,
    sequence: 2,
    conditions: {
      subjectContains: ['urgent', 'important'],
    },
    actions: {
      markImportance: 'high',
    },
  },
];

const mockRuleWithExceptions = {
  id: 'rule-3',
  displayName: 'Receipts to folder',
  isEnabled: true,
  sequence: 3,
  conditions: {
    hasAttachments: true,
    subjectContains: ['invoice', 'receipt', 'payment'],
  },
  actions: {
    moveToFolder: 'folder-receipts',
    markAsRead: true,
  },
  exceptions: {
    fromAddresses: [{ emailAddress: { address: 'tax@withaccounting.com' } }],
    subjectContains: ['FYI'],
  },
};

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  jest.resetAllMocks();
  mockSinglePage();
  jest.spyOn(console, 'error').mockImplementation();
  ensureAuthenticated.mockResolvedValue(mockAccessToken);
});

afterEach(() => {
  console.error.mockRestore();
});

describe('handleListRules', () => {
  it('should list rules as simple list', async () => {
    callGraphAPI.mockResolvedValue({ value: mockRules });

    const result = await handleListRules({});

    expect(result.content[0].text).toContain('Found 2 inbox rules');
    expect(result.content[0].text).toContain('Move newsletters');
    expect(result.content[0].text).toContain('Flag important');
    expect(result.content[0].text).toContain('(Disabled)');
  });

  it('says "Found 1 inbox rule" for one (#376)', async () => {
    callGraphAPI.mockResolvedValue({ value: [mockRules[0]] });
    expect((await handleListRules({})).content[0].text).toContain(
      'Found 1 inbox rule (sorted'
    );
    callGraphAPI.mockResolvedValue({ value: [mockRules[0]] });
    expect(
      (await handleListRules({ includeDetails: true })).content[0].text
    ).toContain('Found 1 inbox rule (sorted');
  });

  it('should list rules with details', async () => {
    callGraphAPI.mockResolvedValue({ value: mockRules });

    const result = await handleListRules({ includeDetails: true });

    expect(result.content[0].text).toContain('Conditions:');
    expect(result.content[0].text).toContain('Actions:');
    expect(result.content[0].text).toContain('news@example.com');
    expect(result.content[0].text).toContain('Mark as read');
  });

  it('should show exceptions in detailed view', async () => {
    callGraphAPI.mockResolvedValue({
      value: [...mockRules, mockRuleWithExceptions],
    });

    const result = await handleListRules({ includeDetails: true });

    expect(result.content[0].text).toContain('Exceptions:');
    expect(result.content[0].text).toContain('tax@withaccounting.com');
    expect(result.content[0].text).toContain('FYI');
  });

  it('should display new condition types', async () => {
    const ruleWithNewConditions = {
      id: 'rule-new',
      displayName: 'Complex rule',
      isEnabled: true,
      sequence: 1,
      conditions: {
        bodyOrSubjectContains: ['urgent', 'asap'],
        senderContains: ['example.com'],
        sentToMe: true,
        sensitivity: 'confidential',
      },
      actions: {
        markImportance: 'high',
        assignCategories: ['Priority'],
        stopProcessingRules: true,
      },
    };
    callGraphAPI.mockResolvedValue({ value: [ruleWithNewConditions] });

    const result = await handleListRules({ includeDetails: true });

    expect(result.content[0].text).toContain('Body/subject contains');
    expect(result.content[0].text).toContain('Sender contains');
    expect(result.content[0].text).toContain('Sent to me');
    expect(result.content[0].text).toContain('Sensitivity: confidential');
    expect(result.content[0].text).toContain('Mark importance: high');
    expect(result.content[0].text).toContain('Assign categories: Priority');
    expect(result.content[0].text).toContain('Stop processing rules');
  });

  it('should handle empty rules', async () => {
    callGraphAPI.mockResolvedValue({ value: [] });

    const result = await handleListRules({});

    expect(result.content[0].text).toContain('No inbox rules found');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleListRules({});

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 503: {"error":{"code":"ServiceUnavailable","message":"secret body text"}}'
        ),
        { status: 503, graphCode: 'ServiceUnavailable' }
      )
    );

    const result = await handleListRules({});

    expect(result.content[0].text).toMatch(
      /^Error listing rules \(503 ServiceUnavailable\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleCreateRule', () => {
  it('should create a rule with from condition and move action', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    resolveFolder.mockResolvedValue({ id: 'target-folder-id' });
    callGraphAPI.mockResolvedValueOnce({ id: 'new-rule-id' });

    const result = await handleCreateRule({
      name: 'Test Rule',
      fromAddresses: 'user@example.com',
      moveToFolder: 'Archive',
    });

    expect(result.content[0].text).toContain('Successfully created rule');
    expect(result.content[0].text).toContain('Test Rule');
    // F-43: rule ID surfaced in response and _meta
    expect(result.content[0].text).toMatch(/\*\*ID\*\*: new-rule-id/);
    expect(result._meta.ruleId).toBe('new-rule-id');
  });

  it('should create a rule with subject condition and markAsRead', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    callGraphAPI.mockResolvedValueOnce({ id: 'new-rule-id' });

    const result = await handleCreateRule({
      name: 'Subject Rule',
      containsSubject: 'newsletter',
      markAsRead: true,
    });

    expect(result.content[0].text).toContain('Successfully created rule');
  });

  it('should create a rule with OR subject keywords', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    callGraphAPI.mockResolvedValueOnce({ id: 'new-rule-id' });

    const result = await handleCreateRule({
      name: 'Receipt Rule',
      containsSubject: 'invoice, receipt, payment',
      hasAttachments: true,
      markAsRead: true,
    });

    expect(result.content[0].text).toContain('Successfully created rule');

    // Verify the POST payload has array of subject keywords
    const postCall = callGraphAPI.mock.calls[1];
    const ruleBody = postCall[3];
    expect(ruleBody.conditions.subjectContains).toEqual([
      'invoice',
      'receipt',
      'payment',
    ]);
    expect(ruleBody.conditions.hasAttachments).toBe(true);
  });

  it('should create a rule with bodyContains', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    callGraphAPI.mockResolvedValueOnce({ id: 'new-rule-id' });

    await handleCreateRule({
      name: 'Body Rule',
      bodyContains: 'urgent, action required',
      markAsRead: true,
    });

    const postCall = callGraphAPI.mock.calls[1];
    expect(postCall[3].conditions.bodyContains).toEqual([
      'urgent',
      'action required',
    ]);
  });

  it('should create a rule with exceptions', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    callGraphAPI.mockResolvedValueOnce({ id: 'new-rule-id' });

    await handleCreateRule({
      name: 'Rule with Exceptions',
      hasAttachments: true,
      containsSubject: 'invoice, receipt',
      markAsRead: true,
      exceptFromAddresses: 'tax@accounting.com',
      exceptSubjectContains: 'FYI, discussion',
    });

    const postCall = callGraphAPI.mock.calls[1];
    expect(postCall[3].exceptions).toBeDefined();
    expect(postCall[3].exceptions.fromAddresses).toEqual([
      { emailAddress: { address: 'tax@accounting.com' } },
    ]);
    expect(postCall[3].exceptions.subjectContains).toEqual([
      'FYI',
      'discussion',
    ]);
  });

  it('should support dryRun without creating', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });

    const result = await handleCreateRule({
      name: 'Dry Run Rule',
      fromAddresses: 'user@example.com',
      markAsRead: true,
      dryRun: true,
    });

    expect(result.content[0].text).toMatch(/\(not (created|applied)\)/);
    expect(result.content[0].text).toContain('Dry Run Rule');
    // Should only have the getInboxRules call, no POST
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
  });

  it('should create a rule with stopProcessingRules', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    callGraphAPI.mockResolvedValueOnce({ id: 'new-rule-id' });

    await handleCreateRule({
      name: 'Stop Rule',
      fromAddresses: 'important@example.com',
      markAsRead: true,
      stopProcessingRules: true,
    });

    const postCall = callGraphAPI.mock.calls[1];
    expect(postCall[3].actions.stopProcessingRules).toBe(true);
  });

  it('should create a rule with deleteMessage and show warning', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    callGraphAPI.mockResolvedValueOnce({ id: 'new-rule-id' });

    const result = await handleCreateRule({
      name: 'Delete Rule',
      senderContains: 'spam',
      deleteMessage: true,
    });

    expect(result.content[0].text).toContain('Successfully created rule');
    expect(result.content[0].text).toContain('Deleted Items');
  });

  it('should create a rule with assignCategories', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    callGraphAPI.mockResolvedValueOnce({ id: 'new-rule-id' });

    await handleCreateRule({
      name: 'Category Rule',
      fromAddresses: 'team@example.com',
      assignCategories: 'Work, Team',
    });

    const postCall = callGraphAPI.mock.calls[1];
    expect(postCall[3].actions.assignCategories).toEqual(['Work', 'Team']);
  });

  it('should create a rule with custom sequence', async () => {
    callGraphAPI.mockResolvedValue({ id: 'new-rule-id', sequence: 5 });

    const result = await handleCreateRule({
      name: 'Priority Rule',
      fromAddresses: 'boss@example.com',
      markAsRead: true,
      sequence: 5,
    });

    expect(result.content[0].text).toContain('Successfully created rule');
    expect(result.content[0].text).toContain('sequence 5');
  });

  it('should require rule name', async () => {
    const result = await handleCreateRule({});

    expect(result.content[0].text).toMatch(
      /^Rule name is required\.\n\nNext step: .*`name`/
    );
  });

  it('should require at least one condition', async () => {
    const result = await handleCreateRule({
      name: 'No Condition',
      markAsRead: true,
    });

    expect(result.content[0].text).toContain('At least one condition');
  });

  it('should require at least one action', async () => {
    const result = await handleCreateRule({
      name: 'No Action',
      fromAddresses: 'user@example.com',
    });

    expect(result.content[0].text).toContain('At least one action');
  });

  it('should reject invalid sequence', async () => {
    const result = await handleCreateRule({
      name: 'Bad Sequence',
      fromAddresses: 'user@example.com',
      markAsRead: true,
      sequence: -1,
    });

    expect(result.content[0].text).toContain(
      '`sequence` must be a whole number of at least 1'
    );
  });

  it('should handle target folder not found', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    resolveFolder.mockRejectedValue(
      resolverError('list', 'Folder "NonExistent" not found.')
    );

    const result = await handleCreateRule({
      name: 'Move Rule',
      fromAddresses: 'user@example.com',
      moveToFolder: 'NonExistent',
    });

    expect(result.content[0].text).toContain('not found');
    // #416: the refusal has its own next step.
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      '\n\nNext step: Nothing was saved.'
    );
  });

  it('a missing folder reads as one line and one next step (#416 review)', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    resolveFolder.mockRejectedValue(
      resolverError('list', 'Folder "Nope" not found.', {
        nextStep: 'Use `folders` action=list to see folders.',
      })
    );

    const result = await handleCreateRule({
      name: 'Move Rule',
      fromAddresses: 'user@example.com',
      moveToFolder: 'Nope',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      'Target folder "Nope" not found.\n\nNext step: Nothing was saved. Run `folders` action=list to find the folder, then retry with its path (e.g. "Parent/Child") or ID in `moveToFolder`.'
    );
  });

  it('the folder step names only the folder parameters that failed (N4)', async () => {
    resolveFolder.mockRejectedValue(
      resolverError('list', 'Folder "Nope" not found.', {
        nextStep: 'List folders.',
      })
    );

    callGraphAPI.mockResolvedValueOnce({ value: [] });
    const copyOnly = await handleCreateRule({
      name: 'Copy Rule',
      fromAddresses: 'user@example.com',
      copyToFolder: 'Nope',
    });
    expect(copyOnly.content[0].text).toContain(
      'Next step: Nothing was saved. Run `folders` action=list to find the folder, then retry with its path (e.g. "Parent/Child") or ID in `copyToFolder`.'
    );
    expect(copyOnly.content[0].text).not.toContain('moveToFolder');

    callGraphAPI.mockResolvedValueOnce({ value: [] });
    const both = await handleCreateRule({
      name: 'Both Rule',
      fromAddresses: 'user@example.com',
      moveToFolder: 'Nope',
      copyToFolder: 'Gone',
    });
    expect(both.content[0].text).toContain(
      'Next step: Nothing was saved. Run `folders` action=list to find the folders, then retry with their paths (e.g. "Parent/Child") or IDs in `moveToFolder` and `copyToFolder`.'
    );
  });

  it('refuses a rule whose folder is missing, even with another action (#440)', async () => {
    resolveFolder.mockRejectedValue(
      resolverError('list', 'Folder "Nope" not found.', {
        nextStep: 'Use `folders` action=list to see folders.',
      })
    );

    const result = await handleCreateRule({
      name: 'Move Rule',
      fromAddresses: 'user@example.com',
      moveToFolder: 'Nope',
      markAsRead: true,
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      'Target folder "Nope" not found.\n\nNext step: Nothing was saved. Run `folders` action=list to find the folder, then retry with its path (e.g. "Parent/Child") or ID in `moveToFolder`.'
    );
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('should move to a nested folder path (#248)', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    resolveFolder.mockResolvedValue({ id: 'nested-folder-id' });
    callGraphAPI.mockResolvedValueOnce({ id: 'new-rule-id' });

    await handleCreateRule({
      name: 'Nested Move',
      fromAddresses: 'user@example.com',
      moveToFolder: 'Triage/Delete',
    });

    expect(resolveFolder).toHaveBeenCalledWith(mockAccessToken, {
      name: 'Triage/Delete',
      forChange: true,
      params: { path: 'moveToFolder' },
    });
    const postCall = callGraphAPI.mock.calls[1];
    expect(postCall[3].actions.moveToFolder).toBe('nested-folder-id');
  });

  it('should not create a rule when the only folder is ambiguous', async () => {
    resolveFolder.mockRejectedValue(
      resolverError(
        'ambiguous',
        'Folder "Delete" is ambiguous — 2 folders match:'
      )
    );

    const result = await handleCreateRule({
      name: 'Ambiguous Move',
      fromAddresses: 'user@example.com',
      moveToFolder: 'Delete',
    });

    expect(result.content[0].text).toContain('not found');
    expect(result.content[0].text).toContain('ambiguous');
    expect(result.content[0].text).toContain('\n\nNext step: ');
    expect(callGraphAPI).not.toHaveBeenCalledWith(
      mockAccessToken,
      'POST',
      expect.anything(),
      expect.anything()
    );
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleCreateRule({
      name: 'Test',
      fromAddresses: 'a@b.com',
      markAsRead: true,
    });

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error on create', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    callGraphAPI.mockRejectedValueOnce(
      Object.assign(
        new Error(
          'API call failed with status 400: {"error":{"code":"ErrorInvalidArgument","message":"secret body text"}}'
        ),
        { status: 400, graphCode: 'ErrorInvalidArgument' }
      )
    );

    const result = await handleCreateRule({
      name: 'Test',
      containsSubject: 'test',
      markAsRead: true,
    });

    // A 400 body is not echoed; the next step says what to check (#408).
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      'Error creating rule (400 ErrorInvalidArgument).'
    );
    expect(result.content[0].text).toContain('dryRun: true');
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleUpdateRule', () => {
  it('refuses a folder it cannot find, with a next step and no PATCH (#416)', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    resolveFolder.mockRejectedValue(
      resolverError('list', 'Folder "Nope" not found.', {
        nextStep: 'List folders.',
      })
    );

    const result = await handleUpdateRule({
      ruleName: 'Move newsletters',
      moveToFolder: 'Nope',
    });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not found');
    expect(result.content[0].text).toContain(
      '\n\nNext step: Nothing was saved.'
    );
    // Only the parameter passed (N4).
    expect(result.content[0].text).toContain('or ID in `moveToFolder`.');
    expect(result.content[0].text).not.toContain('copyToFolder');
    expect(callGraphAPI.mock.calls.some((c) => c[1] === 'PATCH')).toBe(false);
  });

  it('should update rule name', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    callGraphAPI.mockResolvedValueOnce({});

    const result = await handleUpdateRule({
      ruleName: 'Move newsletters',
      name: 'Renamed Rule',
    });

    expect(result.content[0].text).toContain('Successfully updated');
    expect(result.content[0].text).toContain('name');

    const patchCall = callGraphAPI.mock.calls[1];
    expect(patchCall[3].displayName).toBe('Renamed Rule');
  });

  it('should update rule enabled state with before/after rendering (F-45)', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    callGraphAPI.mockResolvedValueOnce({});

    const result = await handleUpdateRule({
      ruleName: 'Move newsletters',
      isEnabled: false,
    });

    // The previous bare 'enabled'/'disabled' string was ambiguous —
    // now show explicit transition.
    expect(result.content[0].text).toContain('isEnabled: true → false');
  });

  it('should render rename with before/after (F-45)', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    callGraphAPI.mockResolvedValueOnce({});

    const result = await handleUpdateRule({
      ruleName: 'Move newsletters',
      name: 'Renamed',
    });

    expect(result.content[0].text).toContain(
      'name: "Move newsletters" → "Renamed"'
    );
  });

  it('should update conditions (replace)', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    callGraphAPI.mockResolvedValueOnce({});

    await handleUpdateRule({
      ruleName: 'Move newsletters',
      containsSubject: 'invoice, receipt',
      hasAttachments: true,
    });

    const patchCall = callGraphAPI.mock.calls[1];
    expect(patchCall[3].conditions.subjectContains).toEqual([
      'invoice',
      'receipt',
    ]);
    expect(patchCall[3].conditions.hasAttachments).toBe(true);
    // fromAddresses should NOT be in patch (not provided in update)
    expect(patchCall[3].conditions.fromAddresses).toBeUndefined();
  });

  it('should update actions', async () => {
    resolveFolder.mockResolvedValue({ id: 'new-folder-id' });
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    callGraphAPI.mockResolvedValueOnce({});

    await handleUpdateRule({
      ruleName: 'Move newsletters',
      moveToFolder: 'Projects',
      stopProcessingRules: true,
    });

    const patchCall = callGraphAPI.mock.calls[1];
    expect(patchCall[3].actions.moveToFolder).toBe('new-folder-id');
    expect(patchCall[3].actions.stopProcessingRules).toBe(true);
  });

  it('should add exceptions to existing rule', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    callGraphAPI.mockResolvedValueOnce({});

    await handleUpdateRule({
      ruleName: 'Move newsletters',
      exceptSenderContains: 'noreply',
    });

    const patchCall = callGraphAPI.mock.calls[1];
    expect(patchCall[3].exceptions.senderContains).toEqual(['noreply']);
  });

  it('a dry run that replaces conditions or actions does not say to use dryRun (#376)', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    const preview = await handleUpdateRule({
      ruleName: 'Move newsletters',
      containsSubject: 'invoice',
      markAsRead: true,
      dryRun: true,
    });
    expect(preview.content[0].text).toContain(
      'Conditions replaced (not merged).'
    );
    expect(preview.content[0].text).toContain('Actions replaced (not merged).');
    expect(preview.content[0].text).not.toMatch(/Use dryRun=true/);
  });

  it('should support dryRun preview', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });

    const result = await handleUpdateRule({
      ruleName: 'Move newsletters',
      name: 'New Name',
      dryRun: true,
    });

    expect(result.content[0].text).toMatch(/\(not (created|applied)\)/);
    expect(result.content[0].text).toContain('CURRENT:');
    expect(result.content[0].text).toContain('AFTER UPDATE:');
    // Should only have the getInboxRules call, no PATCH
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
  });

  it('should update by ruleId', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    callGraphAPI.mockResolvedValueOnce({});

    const result = await handleUpdateRule({
      ruleId: 'rule-1',
      isEnabled: false,
    });

    expect(result.content[0].text).toContain('Successfully updated');
  });

  it('should error when no changes provided', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });

    const result = await handleUpdateRule({ ruleName: 'Move newsletters' });

    expect(result.content[0].text).toContain('No changes specified');
  });

  it('should error when rule not found', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });

    const result = await handleUpdateRule({
      ruleName: 'NonExistent',
      isEnabled: false,
    });

    expect(result.content[0].text).toContain('not found');
  });

  it('should require ruleName or ruleId', async () => {
    const result = await handleUpdateRule({ isEnabled: false });

    expect(result.content[0].text).toContain(
      'Either ruleName or ruleId is required'
    );
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleUpdateRule({
      ruleName: 'Test',
      isEnabled: false,
    });

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    callGraphAPI.mockRejectedValueOnce(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );

    const result = await handleUpdateRule({
      ruleName: 'Move newsletters',
      isEnabled: false,
    });

    expect(result.content[0].text).toMatch(
      /^Error updating rule \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });

  it('should reject invalid sequence', async () => {
    const result = await handleUpdateRule({
      ruleName: 'Test',
      sequence: -1,
    });

    expect(result.content[0].text).toContain(
      '`sequence` must be a whole number of at least 1'
    );
  });
});

describe('handleEditRuleSequence', () => {
  it('should update rule sequence', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    callGraphAPI.mockResolvedValueOnce({ id: 'rule-1', sequence: 5 });

    const result = await handleEditRuleSequence({
      ruleName: 'Move newsletters',
      sequence: 5,
    });

    expect(result.content[0].text).toContain('Successfully updated');
    expect(result.content[0].text).toContain('Move newsletters');
    expect(result.content[0].text).toContain('5');
  });

  it('should require ruleName or ruleId', async () => {
    const result = await handleEditRuleSequence({ sequence: 1 });

    expect(result.content[0].text).toContain('Either ruleName or ruleId');
  });

  it('should require valid sequence', async () => {
    const result = await handleEditRuleSequence({
      ruleName: 'Test',
      sequence: 0,
    });

    expect(result.content[0].text).toContain('whole number of at least 1');
  });

  it('should handle rule not found', async () => {
    callGraphAPI.mockResolvedValue({ value: mockRules });

    const result = await handleEditRuleSequence({
      ruleName: 'NonExistent Rule',
      sequence: 1,
    });

    expect(result.content[0].text).toContain('not found');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleEditRuleSequence({
      ruleName: 'Test',
      sequence: 1,
    });

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    callGraphAPI.mockRejectedValueOnce(
      Object.assign(
        new Error(
          'API call failed with status 404: {"error":{"code":"ErrorItemNotFound","message":"secret body text"}}'
        ),
        { status: 404, graphCode: 'ErrorItemNotFound' }
      )
    );

    const result = await handleEditRuleSequence({
      ruleName: 'Move newsletters',
      sequence: 5,
    });

    expect(result.content[0].text).toContain(
      'Error updating rule sequence (404 ErrorItemNotFound).'
    );
    expect(result.content[0].text).toContain('action=list');
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleDeleteRule', () => {
  it('should delete a rule by name', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    callGraphAPI.mockResolvedValueOnce({});

    const result = await handleDeleteRule({ ruleName: 'Move newsletters' });

    expect(result.content[0].text).toContain('Successfully deleted');
    expect(result.content[0].text).toContain('Move newsletters');
  });

  it('should delete a rule by ID, naming it (#376)', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    callGraphAPI.mockResolvedValueOnce({});

    const result = await handleDeleteRule({ ruleId: 'rule-1' });

    expect(result.content[0].text).toBe(
      'Successfully deleted rule "Move newsletters".'
    );
    expect(callGraphAPI).toHaveBeenLastCalledWith(
      mockAccessToken,
      'DELETE',
      'me/mailFolders/inbox/messageRules/rule-1'
    );
  });

  it('deletes by ID straight away when the rule list fails (#376 review)', async () => {
    callGraphAPI.mockRejectedValueOnce(
      new Error(
        'API call failed with status 503: {"error":{"code":"ServiceUnavailable"}}'
      )
    );
    callGraphAPI.mockResolvedValueOnce({});

    const result = await handleDeleteRule({ ruleId: 'rule-1' });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe(
      'Successfully deleted the rule with ID "rule-1".'
    );
    expect(callGraphAPI).toHaveBeenLastCalledWith(
      mockAccessToken,
      'DELETE',
      'me/mailFolders/inbox/messageRules/rule-1'
    );
  });

  it('does not fall back when the list is refused for sign-in, or for a name (#376 review)', async () => {
    callGraphAPI.mockRejectedValueOnce(
      new Error(
        'API call failed with status 401: {"error":{"code":"InvalidAuthenticationToken"}}'
      )
    );
    const byId = await handleDeleteRule({ ruleId: 'rule-1' });
    expect(byId.isError).toBe(true);
    expect(callGraphAPI).toHaveBeenCalledTimes(1);

    callGraphAPI.mockReset();
    callGraphAPI.mockRejectedValueOnce(
      new Error(
        'API call failed with status 503: {"error":{"code":"ServiceUnavailable"}}'
      )
    );
    const byName = await handleDeleteRule({ ruleName: 'Move newsletters' });
    expect(byName.isError).toBe(true);
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
  });

  it('points an unknown rule name at action=list (#376 review)', async () => {
    callGraphAPI.mockResolvedValue({ value: mockRules });

    const del = await handleDeleteRule({ ruleName: 'Nope' });
    expect(del.content[0].text).toMatch(
      /Next step: .*`manage-rules` action=list/
    );

    const upd = await handleUpdateRule({ ruleName: 'Nope', isEnabled: false });
    expect(upd.isError).toBe(true);
    expect(upd.content[0].text).toMatch(
      /Next step: .*`manage-rules` action=list/
    );

    const reorder = await handleEditRuleSequence({
      ruleName: 'Nope',
      sequence: 2,
    });
    expect(reorder.content[0].text).toMatch(
      /Next step: .*`manage-rules` action=list/
    );
  });

  it('should refuse an unknown rule ID without deleting (#376)', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });

    const result = await handleDeleteRule({ ruleId: 'AQAAnope=' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      'Rule with ID "AQAAnope=" not found.'
    );
    expect(result.content[0].text).toContain('Next step:');
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
  });

  it('should require ruleName or ruleId', async () => {
    const result = await handleDeleteRule({});

    expect(result.content[0].text).toContain('Either ruleName or ruleId');
  });

  it('should handle rule not found', async () => {
    callGraphAPI.mockResolvedValue({ value: mockRules });

    const result = await handleDeleteRule({ ruleName: 'NonExistent' });

    expect(result.content[0].text).toContain('not found');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleDeleteRule({ ruleName: 'Test' });

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: mockRules });
    callGraphAPI.mockRejectedValueOnce(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );

    const result = await handleDeleteRule({ ruleName: 'Move newsletters' });

    expect(result.content[0].text).toMatch(
      /^Error deleting rule \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

// Wave K review (BLOCKER): the fatal-folder check matched "not found" in the
// warning text, so a 400 "isn't a valid folder ID" slipped past it: create
// POSTed a rule with no actions, update PATCHed conditions and dropped the
// move, and an update with only the bad ID said "No changes specified".
describe('a folder ID Graph refuses stops create and update (#416, P5 review)', () => {
  const FOLDER_ID = `AAMkAGI2${'Tg'.repeat(40)}AAA=`;
  const graphFailure = (status, code) =>
    Object.assign(new Error(`API call failed with status ${status}: {}`), {
      status,
      graphCode: code,
    });
  // As the resolver gives them now (P4), and as a raw Graph failure.
  const REFUSALS = [
    [
      '400, from the resolver',
      () =>
        ownError(
          `"${FOLDER_ID}" isn't a valid folder ID (400 ErrorInvalidIdMalformed).`,
          {
            nextStep: 'The folder ID in `moveToFolder` may be stale.',
            status: 400,
            graphCode: 'ErrorInvalidIdMalformed',
          }
        ),
    ],
    [
      '404, from the resolver',
      () =>
        ownError(`Folder "${FOLDER_ID}" not found (404 ErrorItemNotFound).`, {
          nextStep: 'The folder ID in `moveToFolder` may be stale.',
          status: 404,
          graphCode: 'ErrorItemNotFound',
        }),
    ],
    ['400, raw', () => graphFailure(400, 'ErrorInvalidIdMalformed')],
    ['404, raw', () => graphFailure(404, 'ErrorItemNotFound')],
  ];
  const writes = () =>
    callGraphAPI.mock.calls.filter((c) => c[1] === 'POST' || c[1] === 'PATCH');
  const expectRefused = (result) => {
    const text = result.content[0].text;
    expect(result.isError).toBe(true);
    expect(text).toContain(`Target folder "${FOLDER_ID}"`);
    expect(text).toContain('\n\nNext step: Nothing was saved.');
    expect(text).not.toContain('No changes specified');
    expect(writes()).toEqual([]);
  };

  describe.each(REFUSALS)('%s', (_n, make) => {
    beforeEach(() => {
      callGraphAPI.mockReset();
      callGraphAPI.mockResolvedValue({ value: mockRules });
      resolveFolder.mockReset();
      resolveFolder.mockRejectedValue(make());
    });

    it.each([false, true])('create (dryRun %s)', async (dryRun) => {
      const result = await handleCreateRule({
        name: 'Move Rule',
        fromAddresses: 'user@example.com',
        moveToFolder: FOLDER_ID,
        dryRun,
      });
      expectRefused(result);
    });

    it.each([false, true])(
      'update with new conditions (dryRun %s)',
      async (dryRun) => {
        const result = await handleUpdateRule({
          ruleName: 'Move newsletters',
          subjectContains: 'weekly',
          moveToFolder: FOLDER_ID,
          dryRun,
        });
        expectRefused(result);
      }
    );

    it.each([false, true])(
      'update with only the folder (dryRun %s)',
      async (dryRun) => {
        const result = await handleUpdateRule({
          ruleName: 'Move newsletters',
          moveToFolder: FOLDER_ID,
          dryRun,
        });
        expectRefused(result);
      }
    );
  });
});

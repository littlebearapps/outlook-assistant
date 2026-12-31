const {
  handleListCategories,
  handleCreateCategory,
  handleUpdateCategory,
  handleDeleteCategory,
  handleApplyCategory,
  handleGetFocusedInboxOverrides,
  handleSetFocusedInboxOverride,
} = require('../../categories');
const { callGraphAPI, callGraphAPIBatch } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const { batchThrough } = require('../helpers/graph-batch');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

enableSharedMailbox();

const mockAccessToken = 'test_token';

const mockCategory = {
  id: 'cat-1',
  displayName: 'Important',
  color: 'preset0',
};

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  mockSinglePage();
  jest.clearAllMocks();
  callGraphAPIBatch.mockImplementation(batchThrough(callGraphAPI));
  jest.spyOn(console, 'error').mockImplementation();
  ensureAuthenticated.mockResolvedValue(mockAccessToken);
});

afterEach(() => {
  console.error.mockRestore();
});

describe('handleListCategories', () => {
  it('should list categories with colour names', async () => {
    callGraphAPI.mockResolvedValue({ value: [mockCategory] });

    const result = await handleListCategories({});

    expect(result.content[0].text).toContain('Master Categories');
    expect(result.content[0].text).toContain('Important');
    expect(result.content[0].text).toContain('Red');
    expect(result._meta.count).toBe(1);
  });

  it('should emit full IDs (F-9: no truncation)', async () => {
    const longIdCategory = {
      id: 'b906d6f3-1234-5678-90ab-cdef01234567',
      displayName: 'WithLongId',
      color: 'preset0',
    };
    callGraphAPI.mockResolvedValue({ value: [longIdCategory] });

    const result = await handleListCategories({});

    expect(result.content[0].text).toContain(longIdCategory.id);
    expect(result.content[0].text).not.toContain('b906d6f3...');
  });

  it('should handle empty categories', async () => {
    callGraphAPI.mockResolvedValue({ value: [] });

    const result = await handleListCategories({});

    expect(result.content[0].text).toContain('No categories found');
  });

  it('should support minimal verbosity', async () => {
    callGraphAPI.mockResolvedValue({ value: [mockCategory] });

    const result = await handleListCategories({ outputVerbosity: 'minimal' });

    expect(result.content[0].text).toContain('- Important');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleListCategories({});

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );

    const result = await handleListCategories({});

    expect(result.content[0].text).toMatch(
      /^Error listing categories \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleCreateCategory', () => {
  it('should create a category', async () => {
    callGraphAPI.mockResolvedValue({
      id: 'new-cat',
      displayName: 'Work',
      color: 'preset7',
    });

    const result = await handleCreateCategory({
      displayName: 'Work',
      color: 'preset7',
    });

    expect(result.content[0].text).toContain('Category created');
    expect(result.content[0].text).toContain('Work');
    expect(result.content[0].text).toContain('Blue');
  });

  it('should default to preset0 (Red) when no colour specified', async () => {
    callGraphAPI.mockResolvedValue({
      id: 'new-cat',
      displayName: 'Test',
      color: 'preset0',
    });

    await handleCreateCategory({ displayName: 'Test' });

    expect(callGraphAPI).toHaveBeenCalledWith(
      mockAccessToken,
      'POST',
      'me/outlook/masterCategories',
      expect.objectContaining({ color: 'preset0' })
    );
  });

  it('should require displayName', async () => {
    const result = await handleCreateCategory({});

    expect(result.content[0].text).toContain('displayName) is required');
  });

  it('should reject invalid colour', async () => {
    const result = await handleCreateCategory({
      displayName: 'Test',
      color: 'invalid',
    });

    expect(result.content[0].text).toContain('Invalid color');
  });

  it('should handle duplicate category', async () => {
    callGraphAPI.mockRejectedValue(new Error('already exists'));

    const result = await handleCreateCategory({ displayName: 'Existing' });

    expect(result.content[0].text).toContain('already exists');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleCreateCategory({ displayName: 'Test' });

    expect(result.content[0].text).toContain('Authentication required');
  });
});

describe('handleUpdateCategory', () => {
  it('should update a category', async () => {
    callGraphAPI
      .mockResolvedValueOnce({}) // PATCH
      .mockResolvedValueOnce({
        id: 'cat-1',
        displayName: 'Updated',
        color: 'preset4',
      }); // GET fresh state

    const result = await handleUpdateCategory({
      id: 'cat-1',
      displayName: 'Updated',
      color: 'preset4',
    });

    expect(result.content[0].text).toContain('Category updated');
    expect(result.content[0].text).toContain('Green');
    // No divergence warning when Graph stored what was requested
    expect(result.content[0].text).not.toMatch(/Warning/);
  });

  it('should warn when Graph silently drops the color update (F-35)', async () => {
    callGraphAPI
      .mockResolvedValueOnce({}) // PATCH
      .mockResolvedValueOnce({
        id: 'cat-1',
        displayName: 'Important',
        color: 'preset0', // Graph kept the original color
      }); // GET fresh state

    const result = await handleUpdateCategory({
      id: 'cat-1',
      color: 'preset5', // requested orange, Graph stored red
    });

    expect(result.content[0].text).toMatch(/Warning/);
    expect(result.content[0].text).toMatch(
      /Requested color `preset5`.*Graph stored `preset0`/
    );
    expect(result.content[0].text).toMatch(
      /master-category colors may be immutable/
    );
  });

  it('should accept categoryId as deprecated alias for id (F-34)', async () => {
    callGraphAPI
      .mockResolvedValueOnce({}) // PATCH
      .mockResolvedValueOnce({
        id: 'cat-1',
        displayName: 'Renamed',
        color: 'preset0',
      });

    const result = await handleUpdateCategory({
      categoryId: 'cat-1', // legacy param name
      displayName: 'Renamed',
    });

    expect(result.content[0].text).toContain('Category updated');
    // Confirm PATCH was sent to the right ID
    expect(callGraphAPI.mock.calls[0][2]).toBe(
      'me/outlook/masterCategories/cat-1'
    );
  });

  it('should require ID', async () => {
    const result = await handleUpdateCategory({ displayName: 'Test' });

    expect(result.content[0].text).toContain('Category ID is required');
  });

  it('should require at least displayName or colour', async () => {
    const result = await handleUpdateCategory({ id: 'cat-1' });

    expect(result.content[0].text).toContain(
      'At least one of displayName or color'
    );
  });

  it('should reject invalid colour', async () => {
    const result = await handleUpdateCategory({
      id: 'cat-1',
      color: 'bad',
    });

    expect(result.content[0].text).toContain('Invalid color');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleUpdateCategory({
      id: 'cat-1',
      displayName: 'Test',
    });

    expect(result.content[0].text).toContain('Authentication required');
  });
});

describe('handleDeleteCategory', () => {
  it('should delete a category', async () => {
    callGraphAPI.mockResolvedValue({});

    const result = await handleDeleteCategory({ id: 'cat-1' });

    expect(result.content[0].text).toContain('Category deleted');
  });

  it('should accept categoryId as deprecated alias for id (F-34)', async () => {
    callGraphAPI.mockResolvedValue({});

    const result = await handleDeleteCategory({ categoryId: 'cat-1' });

    expect(result.content[0].text).toContain('Category deleted');
    expect(callGraphAPI.mock.calls[0][2]).toBe(
      'me/outlook/masterCategories/cat-1'
    );
  });

  it('should require ID', async () => {
    const result = await handleDeleteCategory({});

    expect(result.content[0].text).toContain('Category ID is required');
  });

  it('should handle not found error', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 404: {"error":{"code":"ErrorItemNotFound","message":"secret body text"}}'
        ),
        { status: 404, graphCode: 'ErrorItemNotFound' }
      )
    );

    const result = await handleDeleteCategory({ id: 'bad-id' });

    expect(result.content[0].text).toContain('Category not found');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleDeleteCategory({ id: 'cat-1' });

    expect(result.content[0].text).toContain('Authentication required');
  });
});

describe('handleApplyCategory', () => {
  it('lists a failed message by status and code, never the body (#408)', async () => {
    callGraphAPI
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(
        Object.assign(
          new Error(
            'API call failed with status 404: {"error":{"code":"ErrorItemNotFound","message":"secret body text"}}'
          ),
          { status: 404, graphCode: 'ErrorItemNotFound' }
        )
      );

    const result = await handleApplyCategory({
      messageIds: ['msg-1', 'msg-2'],
      categories: ['Work'],
    });

    expect(result.content[0].text).toContain('1 error(s):');
    expect(result.content[0].text).toContain('404 ErrorItemNotFound');
    expect(JSON.stringify(result)).not.toContain('secret body text');
  });

  it('should apply categories to a single message (set)', async () => {
    callGraphAPI.mockResolvedValue({});

    const result = await handleApplyCategory({
      messageId: 'msg-1',
      categories: ['Important'],
    });

    expect(result.content[0].text).toContain('applied to 1 message');
  });

  it('should apply categories to multiple messages', async () => {
    callGraphAPI.mockResolvedValue({});

    const result = await handleApplyCategory({
      messageIds: ['msg-1', 'msg-2'],
      categories: ['Work'],
    });

    expect(result.content[0].text).toContain('applied to 2 message');
  });

  it('should add categories to existing ones', async () => {
    // First call: GET current categories; Second call: PATCH
    callGraphAPI
      .mockResolvedValueOnce({ categories: ['Old'] })
      .mockResolvedValueOnce({});

    const result = await handleApplyCategory({
      messageId: 'msg-1',
      categories: ['New'],
      action: 'add',
    });

    expect(result.content[0].text).toContain('applied to 1 message');
  });

  it('should remove categories', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ categories: ['Keep', 'Remove'] })
      .mockResolvedValueOnce({});

    const result = await handleApplyCategory({
      messageId: 'msg-1',
      categories: ['Remove'],
      action: 'remove',
    });

    expect(result.content[0].text).toContain('removed from 1 message');
  });

  it('should target a shared mailbox when sharedMailbox is provided', async () => {
    callGraphAPI.mockResolvedValue({});

    await handleApplyCategory({
      messageId: 'msg-1',
      categories: ['Important'],
      sharedMailbox: 'shared@company.com',
    });

    expect(callGraphAPI).toHaveBeenCalledWith(
      mockAccessToken,
      'PATCH',
      'users/shared@company.com/messages/msg-1',
      { categories: ['Important'] }
    );
  });

  it('should accept email as an alias and prefix the add-GET too', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ categories: ['Old'] })
      .mockResolvedValueOnce({});

    await handleApplyCategory({
      messageId: 'msg-1',
      categories: ['New'],
      action: 'add',
      email: 'shared@company.com',
    });

    expect(callGraphAPI).toHaveBeenNthCalledWith(
      1,
      mockAccessToken,
      'GET',
      'users/shared@company.com/messages/msg-1',
      null,
      { $select: 'categories' }
    );
    expect(callGraphAPI).toHaveBeenNthCalledWith(
      2,
      mockAccessToken,
      'PATCH',
      'users/shared@company.com/messages/msg-1',
      { categories: ['Old', 'New'] }
    );
  });

  it('should default to the signed-in mailbox (me) when no shared mailbox', async () => {
    callGraphAPI.mockResolvedValue({});

    await handleApplyCategory({
      messageId: 'msg-1',
      categories: ['Important'],
    });

    expect(callGraphAPI).toHaveBeenCalledWith(
      mockAccessToken,
      'PATCH',
      'me/messages/msg-1',
      { categories: ['Important'] }
    );
  });

  it('its description states what happens to a name outside the master list (#415)', () => {
    const { categoriesTools } = require('../../categories');
    const tool = categoriesTools.find((t) => t.name === 'apply-category');
    const texts = [
      tool.description,
      ...Object.values(tool.inputSchema.properties).map((p) => p.description),
    ].join(' ');
    expect(texts).not.toMatch(/must already exist/i);
    expect(tool.description).toMatch(/any name/i);
    expect(tool.description).toMatch(/without a colour/);
  });

  describe('names missing from the master list (#376)', () => {
    const masterGet = (call) =>
      call[1] === 'GET' && call[2].endsWith('/outlook/masterCategories');

    it('notes them after applying, with one extra GET and the same PATCH', async () => {
      callGraphAPI.mockImplementation((_t, method, path) =>
        Promise.resolve(
          method === 'GET' && path === 'me/outlook/masterCategories'
            ? { value: [{ displayName: 'important', color: 'preset0' }] }
            : {}
        )
      );

      const result = await handleApplyCategory({
        messageIds: ['msg-1', 'msg-2'],
        categories: ['Important', 'Typo'],
      });

      const text = result.content[0].text;
      expect(text).toContain('applied to 2 message');
      expect(text).toMatch(/"Typo" isn't in the master category list/);
      expect(text).toMatch(/without a colour/);
      expect(text).toContain('`manage-category` action=create');
      expect(text).not.toMatch(/"Important" isn't/);
      expect(result._meta.notInMasterList).toEqual(['Typo']);
      expect(callGraphAPI.mock.calls.filter(masterGet)).toHaveLength(1);
      const patches = callGraphAPI.mock.calls.filter((c) => c[1] === 'PATCH');
      expect(patches.map((c) => c[3])).toEqual([
        { categories: ['Important', 'Typo'] },
        { categories: ['Important', 'Typo'] },
      ]);
    });

    it('keeps a name with a line break on one line (#605 review)', async () => {
      callGraphAPI.mockImplementation((_t, method, path) =>
        Promise.resolve(
          method === 'GET' && path === 'me/outlook/masterCategories'
            ? { value: [] }
            : {}
        )
      );
      const { content } = await handleApplyCategory({
        messageId: 'msg-1',
        categories: ['Red\n- Blue'],
      });
      expect(content[0].text).not.toMatch(/^- Blue/m);
      expect(content[0].text).toMatch(
        /Red.*Blue.* in the master category list/
      );
    });

    it('says nothing when every name is a master category', async () => {
      callGraphAPI.mockImplementation((_t, method, path) =>
        Promise.resolve(
          method === 'GET' && path === 'me/outlook/masterCategories'
            ? { value: [{ displayName: 'Important' }] }
            : {}
        )
      );
      const result = await handleApplyCategory({
        messageId: 'msg-1',
        categories: ['Important'],
      });
      expect(result.content[0].text).not.toMatch(/master category list/);
      expect(result._meta.notInMasterList).toBeUndefined();
    });

    it("checks the shared mailbox's own list", async () => {
      callGraphAPI.mockResolvedValue({ value: [] });
      const result = await handleApplyCategory({
        messageId: 'msg-1',
        categories: ['Team'],
        sharedMailbox: 'shared@company.com',
      });
      expect(callGraphAPI).toHaveBeenCalledWith(
        mockAccessToken,
        'GET',
        'users/shared@company.com/outlook/masterCategories'
      );
      expect(result.content[0].text).toMatch(/"Team" isn't in the master/);
    });

    it('with a shared mailbox, names that list and gives no create advice (#376 review)', async () => {
      callGraphAPI.mockResolvedValue({ value: [] });
      const result = await handleApplyCategory({
        messageId: 'msg-1',
        categories: ['Team'],
        sharedMailbox: 'shared@company.com',
      });
      const text = result.content[0].text;
      expect(text).toContain(
        '"Team" isn\'t in the master category list of shared@company.com, so Outlook shows it without a colour.'
      );
      expect(text).not.toContain('manage-category');
    });

    it("skips the check for remove, and when the list can't be read", async () => {
      callGraphAPI
        .mockResolvedValueOnce({ categories: ['X'] })
        .mockResolvedValueOnce({});
      await handleApplyCategory({
        messageId: 'msg-1',
        categories: ['X'],
        action: 'remove',
      });
      expect(callGraphAPI.mock.calls.filter(masterGet)).toHaveLength(0);

      callGraphAPI.mockReset();
      callGraphAPI.mockImplementation((_t, method) =>
        method === 'GET'
          ? Promise.reject(new Error('403 Forbidden'))
          : Promise.resolve({})
      );
      const result = await handleApplyCategory({
        messageId: 'msg-1',
        categories: ['Typo'],
      });
      expect(result.isError).toBeUndefined();
      expect(result.content[0].text).toContain('applied to 1 message');
      expect(result.content[0].text).not.toMatch(/master category list/);
    });
  });

  it('should require message IDs', async () => {
    const result = await handleApplyCategory({ categories: ['Test'] });

    expect(result.content[0].text).toContain('Message ID');
  });

  it('should require categories array', async () => {
    const result = await handleApplyCategory({ messageId: 'msg-1' });

    expect(result.content[0].text).toContain('Categories array is required');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleApplyCategory({
      messageId: 'msg-1',
      categories: ['Test'],
    });

    expect(result.content[0].text).toContain('Authentication required');
  });
});

describe('handleGetFocusedInboxOverrides', () => {
  const mockOverride = {
    id: 'override-1',
    classifyAs: 'focused',
    senderEmailAddress: {
      name: 'Boss',
      address: 'boss@example.com',
    },
  };

  it('should list focused inbox overrides', async () => {
    callGraphAPI.mockResolvedValue({ value: [mockOverride] });

    const result = await handleGetFocusedInboxOverrides({});

    expect(result.content[0].text).toContain('Focused Inbox Overrides');
    expect(result.content[0].text).toContain('boss@example.com');
    expect(result._meta.count).toBe(1);
  });

  it('should handle empty overrides', async () => {
    callGraphAPI.mockResolvedValue({ value: [] });

    const result = await handleGetFocusedInboxOverrides({});

    expect(result.content[0].text).toContain('No Focused Inbox overrides');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleGetFocusedInboxOverrides({});

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockRejectedValue(
      Object.assign(
        new Error(
          'API call failed with status 500: {"error":{"code":"InternalServerError","message":"secret body text"}}'
        ),
        { status: 500, graphCode: 'InternalServerError' }
      )
    );

    const result = await handleGetFocusedInboxOverrides({});

    expect(result.content[0].text).toMatch(
      /^Error getting Focused Inbox overrides \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleSetFocusedInboxOverride', () => {
  it('strips @odata keys from _meta.override (#376)', async () => {
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    callGraphAPI.mockResolvedValueOnce({
      '@odata.context':
        "https://graph.microsoft.com/v1.0/$metadata#users('me%40example.com')/inferenceClassification/overrides/$entity",
      id: 'new-override',
      classifyAs: 'focused',
      senderEmailAddress: { name: 'Boss', address: 'boss@example.com' },
    });

    const result = await handleSetFocusedInboxOverride({
      emailAddress: 'boss@example.com',
    });

    expect(result._meta.override).toEqual({
      id: 'new-override',
      classifyAs: 'focused',
      senderEmailAddress: { name: 'Boss', address: 'boss@example.com' },
    });
  });

  it('should create a new override', async () => {
    // First call: GET existing overrides (empty)
    callGraphAPI.mockResolvedValueOnce({ value: [] });
    // Second call: POST new override
    callGraphAPI.mockResolvedValueOnce({
      id: 'new-override',
      classifyAs: 'focused',
      senderEmailAddress: { name: 'Boss', address: 'boss@example.com' },
    });

    const result = await handleSetFocusedInboxOverride({
      emailAddress: 'boss@example.com',
      name: 'Boss',
    });

    expect(result.content[0].text).toContain('Created override');
    expect(result.content[0].text).toContain('Focused inbox');
  });

  it('should update an existing override', async () => {
    callGraphAPI.mockResolvedValueOnce({
      value: [
        {
          id: 'existing-override',
          classifyAs: 'other',
          senderEmailAddress: { address: 'boss@example.com' },
        },
      ],
    });
    callGraphAPI.mockResolvedValueOnce({
      id: 'existing-override',
      classifyAs: 'focused',
      senderEmailAddress: { name: 'Boss', address: 'boss@example.com' },
    });

    const result = await handleSetFocusedInboxOverride({
      emailAddress: 'boss@example.com',
      classifyAs: 'focused',
    });

    expect(result.content[0].text).toContain('Updated override');
  });

  describe('the name of an existing override (#487)', () => {
    /** Graph as checked live: it keeps the stored name when none is sent. */
    const update = async (args) => {
      const stored = { name: 'The Boss', address: 'boss@example.com' };
      callGraphAPI.mockImplementation((_token, method, _path, data) =>
        Promise.resolve(
          method === 'GET'
            ? { value: [{ id: 'o1', senderEmailAddress: stored }] }
            : {
                id: 'o1',
                classifyAs: data.classifyAs,
                senderEmailAddress: { ...stored, ...data.senderEmailAddress },
              }
        )
      );
      const result = await handleSetFocusedInboxOverride({
        emailAddress: 'boss@example.com',
        classifyAs: 'other',
        ...args,
      });
      const [, method, , body] = callGraphAPI.mock.calls.at(-1);
      expect(method).toBe('PATCH');
      return { text: result.content[0].text, body };
    };

    it.each([{}, { name: '' }])(
      'is kept when none is given (%j)',
      async (args) => {
        const { text, body } = await update(args);
        expect(body).toEqual({
          classifyAs: 'other',
          senderEmailAddress: { address: 'boss@example.com' },
        });
        expect(text).toContain('**The Boss** <boss@example.com>');
      }
    );

    it('is changed when one is given', async () => {
      const { text, body } = await update({ name: 'New Name' });
      expect(body.senderEmailAddress.name).toBe('New Name');
      expect(text).toContain('**New Name**');
    });
  });

  it('shows the stored name if the update reply leaves it out', async () => {
    callGraphAPI
      .mockResolvedValueOnce({
        value: [
          {
            id: 'o1',
            senderEmailAddress: { name: 'Boss', address: 'boss@example.com' },
          },
        ],
      })
      .mockResolvedValueOnce({ id: 'o1', classifyAs: 'other' });

    const result = await handleSetFocusedInboxOverride({
      emailAddress: 'boss@example.com',
      classifyAs: 'other',
    });

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('**Boss** <boss@example.com>');
  });

  it('should delete an existing override', async () => {
    callGraphAPI.mockResolvedValueOnce({
      value: [
        {
          id: 'existing-override',
          senderEmailAddress: { address: 'boss@example.com' },
        },
      ],
    });
    callGraphAPI.mockResolvedValueOnce({});

    const result = await handleSetFocusedInboxOverride({
      emailAddress: 'boss@example.com',
      action: 'delete',
    });

    expect(result.content[0].text).toContain('Removed override');
  });

  it('should handle delete when no override exists', async () => {
    callGraphAPI.mockResolvedValue({ value: [] });

    const result = await handleSetFocusedInboxOverride({
      emailAddress: 'nobody@example.com',
      action: 'delete',
    });

    expect(result.content[0].text).toContain('No override found');
  });

  it('should require email address', async () => {
    const result = await handleSetFocusedInboxOverride({});

    expect(result.content[0].text).toContain('Email address is required');
  });

  it('should reject invalid classifyAs', async () => {
    const result = await handleSetFocusedInboxOverride({
      emailAddress: 'test@example.com',
      classifyAs: 'invalid',
    });

    expect(result.content[0].text).toContain(
      "classifyAs must be 'focused' or 'other'"
    );
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleSetFocusedInboxOverride({
      emailAddress: 'test@example.com',
    });

    expect(result.content[0].text).toContain('Authentication required');
  });
});

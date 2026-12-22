const {
  handleListContacts,
  handleSearchContacts,
  handleGetContact,
  handleCreateContact,
  handleUpdateContact,
  handleDeleteContact,
  handleSearchPeople,
  contactsTools,
} = require('../../contacts');
const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');

jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const mockAccessToken = 'test_token';

const mockContact = {
  id: 'contact-1',
  displayName: 'John Smith',
  emailAddresses: [{ address: 'john@example.com' }],
  mobilePhone: '+61400000000',
  businessPhones: ['+61300000000'],
  companyName: 'Acme Corp',
  jobTitle: 'Engineer',
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation();
  ensureAuthenticated.mockResolvedValue(mockAccessToken);
});

afterEach(() => {
  console.error.mockRestore();
});

describe('handleListContacts', () => {
  it('should list contacts successfully', async () => {
    callGraphAPI.mockResolvedValue({ value: [mockContact] });

    const result = await handleListContacts({});

    expect(result.content[0].text).toContain('# Contacts');
    expect(result.content[0].text).toContain('John Smith');
    expect(result._meta.count).toBe(1);
  });

  it('should label jobTitle and companyName separately (F-40)', async () => {
    callGraphAPI.mockResolvedValue({ value: [mockContact] });

    const result = await handleListContacts({});

    // Previously both were squashed into a single 'Company' line as
    // "Engineer at Acme Corp", which mislabeled jobTitle.
    expect(result.content[0].text).toContain('**Job Title**: Engineer');
    expect(result.content[0].text).toContain('**Company**: Acme Corp');
    expect(result.content[0].text).not.toContain('Engineer at Acme Corp');
  });

  it('should handle empty contacts', async () => {
    callGraphAPI.mockResolvedValue({ value: [] });

    const result = await handleListContacts({});

    expect(result.content[0].text).toContain('**Showing**: 0');
  });

  it('surfaces pagination hint when more results exist (F-22)', async () => {
    callGraphAPI.mockResolvedValue({
      value: Array.from({ length: 50 }, (_, i) => ({
        ...mockContact,
        id: `c-${i}`,
        displayName: `Person ${i}`,
      })),
      '@odata.count': 137,
      '@odata.nextLink': 'https://graph.microsoft.com/...&$skip=50',
    });

    const result = await handleListContacts({});

    expect(result.content[0].text).toMatch(/Showing.*50 of 137/);
    expect(result.content[0].text).toMatch(/skip: 50/);
    expect(result._meta.hasMore).toBe(true);
    expect(result._meta.totalAvailable).toBe(137);
  });

  it('should respect count parameter', async () => {
    callGraphAPI.mockResolvedValue({ value: [] });

    await handleListContacts({ count: 10 });

    expect(callGraphAPI).toHaveBeenCalledWith(
      mockAccessToken,
      'GET',
      'me/contacts',
      null,
      expect.objectContaining({ $top: 10 })
    );
  });

  it('should cap count at 100', async () => {
    callGraphAPI.mockResolvedValue({ value: [] });

    await handleListContacts({ count: 200 });

    expect(callGraphAPI).toHaveBeenCalledWith(
      mockAccessToken,
      'GET',
      'me/contacts',
      null,
      expect.objectContaining({ $top: 100 })
    );
  });

  it('should use contact folder when specified', async () => {
    callGraphAPI.mockResolvedValue({ value: [] });

    await handleListContacts({ folder: 'folder-123' });

    expect(callGraphAPI).toHaveBeenCalledWith(
      mockAccessToken,
      'GET',
      'me/contactFolders/folder-123/contacts',
      null,
      expect.any(Object)
    );
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleListContacts({});

    expect(result.content[0].text).toContain('Authentication required');
  });

  it('should handle API error', async () => {
    callGraphAPI.mockRejectedValue(new Error('Graph API Error'));

    const result = await handleListContacts({});

    // Status and code only (none here); the error text goes to the debug
    // log (#250), and the next step is the shared retry step (#412)
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^Error listing contacts\./);
    expect(result.content[0].text).toMatch(/Next step: .*retry/);
    expect(result.content[0].text).not.toContain('Graph API Error');
  });
});

describe('handleSearchContacts', () => {
  it('should search contacts by query', async () => {
    callGraphAPI.mockResolvedValue({ value: [mockContact] });

    const result = await handleSearchContacts({ query: 'john' });

    expect(result.content[0].text).toContain('Contact Search Results');
    expect(result.content[0].text).toContain('"john"');
    expect(result._meta.query).toBe('john');
  });

  it('should require query parameter', async () => {
    const result = await handleSearchContacts({});

    expect(result.content[0].text).toBe('Search query is required.');
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleSearchContacts({ query: 'test' });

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

    const result = await handleSearchContacts({ query: 'test' });

    expect(result.content[0].text).toMatch(
      /^Error searching contacts \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleGetContact', () => {
  it('should get a contact by ID', async () => {
    callGraphAPI.mockResolvedValue(mockContact);

    const result = await handleGetContact({ id: 'contact-1' });

    expect(result.content[0].text).toContain('Contact Details');
    expect(result.content[0].text).toContain('John Smith');
    expect(result._meta.contactId).toBe('contact-1');
  });

  it('should require contact ID', async () => {
    const result = await handleGetContact({});

    expect(result.content[0].text).toBe('Contact ID is required.');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleGetContact({ id: 'contact-1' });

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

    const result = await handleGetContact({ id: 'bad-id' });

    expect(result.content[0].text).toMatch(
      /^Error getting contact \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleCreateContact', () => {
  it('should create a contact with display name', async () => {
    callGraphAPI.mockResolvedValue({ ...mockContact, id: 'new-contact' });

    const result = await handleCreateContact({ displayName: 'John Smith' });

    expect(result.content[0].text).toContain('Contact Created');
    expect(callGraphAPI).toHaveBeenCalledWith(
      mockAccessToken,
      'POST',
      'me/contacts',
      expect.objectContaining({
        displayName: 'John Smith',
        givenName: 'John',
        surname: 'Smith',
      })
    );
  });

  it('should create a contact with email only', async () => {
    callGraphAPI.mockResolvedValue({ ...mockContact, id: 'new-contact' });

    const result = await handleCreateContact({ email: 'john@example.com' });

    expect(result.content[0].text).toContain('Contact Created');
  });

  it('should require displayName or email', async () => {
    const result = await handleCreateContact({});

    expect(result.content[0].text).toMatch(
      /At least displayName, firstName\/lastName, email, or emails is required/
    );
  });

  it('should accept firstName/lastName as structured input (F-39)', async () => {
    callGraphAPI.mockResolvedValue({ ...mockContact, id: 'new-contact' });

    await handleCreateContact({
      firstName: 'Jane',
      lastName: 'Doe',
      email: 'jane@example.com',
    });

    expect(callGraphAPI).toHaveBeenCalledWith(
      mockAccessToken,
      'POST',
      'me/contacts',
      expect.objectContaining({
        givenName: 'Jane',
        surname: 'Doe',
        displayName: 'Jane Doe',
      })
    );
  });

  it('should accept emails array (F-39)', async () => {
    callGraphAPI.mockResolvedValue({ ...mockContact, id: 'new-contact' });

    await handleCreateContact({
      displayName: 'Multi Mail',
      emails: ['a@example.com', 'b@example.com'],
    });

    const patchCall = callGraphAPI.mock.calls[0];
    const body = patchCall[3];
    expect(body.emailAddresses).toEqual([
      { address: 'a@example.com', name: 'Multi Mail' },
      { address: 'b@example.com', name: 'Multi Mail' },
    ]);
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleCreateContact({ displayName: 'Test' });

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

    const result = await handleCreateContact({ displayName: 'Test' });

    expect(result.content[0].text).toMatch(
      /^Error creating contact \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleUpdateContact', () => {
  it('should update a contact', async () => {
    callGraphAPI.mockResolvedValue({
      ...mockContact,
      displayName: 'John Updated',
    });

    const result = await handleUpdateContact({
      id: 'contact-1',
      displayName: 'John Updated',
    });

    expect(result.content[0].text).toContain('Contact Updated');
    expect(callGraphAPI).toHaveBeenCalledWith(
      mockAccessToken,
      'PATCH',
      expect.stringContaining('me/contacts/'),
      expect.objectContaining({ displayName: 'John Updated' })
    );
  });

  it('should require contact ID', async () => {
    const result = await handleUpdateContact({ displayName: 'Test' });

    expect(result.content[0].text).toBe('Contact ID is required.');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleUpdateContact({
      id: 'contact-1',
      displayName: 'Test',
    });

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

    const result = await handleUpdateContact({
      id: 'contact-1',
      displayName: 'Test',
    });

    expect(result.content[0].text).toMatch(
      /^Error updating contact \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });

  describe('every offered field is applied (#366)', () => {
    const patchBody = () => callGraphAPI.mock.calls[0][3];

    beforeEach(() => callGraphAPI.mockResolvedValue(mockContact));

    it('applies firstName and lastName', async () => {
      await handleUpdateContact({
        id: 'contact-1',
        firstName: 'Jane',
        lastName: 'Doe',
      });
      expect(patchBody()).toEqual({ givenName: 'Jane', surname: 'Doe' });
    });

    it('lets firstName/lastName win over a split displayName', async () => {
      await handleUpdateContact({
        id: 'contact-1',
        displayName: 'J. R. Doe',
        firstName: 'Jane',
      });
      expect(patchBody()).toEqual({
        displayName: 'J. R. Doe',
        givenName: 'Jane',
        surname: 'R. Doe',
      });
    });

    it('applies emails, first entry first, together with email', async () => {
      await handleUpdateContact({
        id: 'contact-1',
        email: 'a@example.invalid',
        emails: ['b@example.invalid', 'c@example.invalid'],
      });
      expect(patchBody().emailAddresses.map((e) => e.address)).toEqual([
        'a@example.invalid',
        'b@example.invalid',
        'c@example.invalid',
      ]);
    });

    it('clears the addresses with an empty emails list', async () => {
      await handleUpdateContact({ id: 'contact-1', emails: [] });
      expect(patchBody()).toEqual({ emailAddresses: [] });
    });

    it('refuses an update with nothing to change, without a request', async () => {
      const result = await handleUpdateContact({ id: 'contact-1' });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/Nothing to update/);
      expect(callGraphAPI).not.toHaveBeenCalled();
    });

    it('names the changed fields in _meta', async () => {
      const result = await handleUpdateContact({
        id: 'contact-1',
        jobTitle: 't',
        emails: ['a@example.invalid'],
      });
      expect(result._meta.updatedFields).toEqual(['emails', 'jobTitle']);
    });
  });
});

describe('handleDeleteContact', () => {
  it('should delete a contact', async () => {
    callGraphAPI.mockResolvedValue({});

    const result = await handleDeleteContact({ id: 'contact-1' });

    expect(result.content[0].text).toContain('Contact Deleted');
    expect(result.content[0].text).toContain('contact-1');
    expect(result._meta.deleted).toBe(true);
  });

  it('should require contact ID', async () => {
    const result = await handleDeleteContact({});

    expect(result.content[0].text).toBe('Contact ID is required.');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleDeleteContact({ id: 'contact-1' });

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

    const result = await handleDeleteContact({ id: 'contact-1' });

    expect(result.content[0].text).toMatch(
      /^Error deleting contact \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });
});

describe('handleSearchPeople', () => {
  const mockPerson = {
    displayName: 'Jane Doe',
    scoredEmailAddresses: [{ address: 'jane@example.com' }],
    companyName: 'Acme Corp',
    jobTitle: 'Manager',
    personType: { class: 'Person' },
    phones: [{ number: '+61400111222' }],
  };

  it('should search people by query', async () => {
    callGraphAPI.mockResolvedValue({ value: [mockPerson] });

    const result = await handleSearchPeople({ query: 'jane' });

    expect(result.content[0].text).toContain('People Search Results');
    expect(result.content[0].text).toContain('Jane Doe');
    expect(result.content[0].text).toContain('jane@example.com');
    expect(result._meta.query).toBe('jane');
  });

  it('should require query parameter', async () => {
    const result = await handleSearchPeople({});

    expect(result.content[0].text).toBe('Search query is required.');
  });

  it('should handle empty results', async () => {
    callGraphAPI.mockResolvedValue({ value: [] });

    const result = await handleSearchPeople({ query: 'nobody' });

    expect(result.content[0].text).toContain('**Found**: 0');
  });

  it('should handle auth error', async () => {
    ensureAuthenticated.mockRejectedValue(new Error('Authentication required'));

    const result = await handleSearchPeople({ query: 'test' });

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

    const result = await handleSearchPeople({ query: 'test' });

    expect(result.content[0].text).toMatch(
      /^Error searching people \(500 InternalServerError\)\.\n\nNext step: /
    );
    expect(result.content[0].text).not.toContain('secret body text');
  });

  describe('$search phrase escaping (#251)', () => {
    it('backslash-escapes double quotes in the query', async () => {
      callGraphAPI.mockResolvedValue({ value: [] });

      await handleSearchPeople({ query: 'Sam "the man" Lee' });

      const [, , , , params] = callGraphAPI.mock.calls[0];
      expect(params.$search).toBe('"Sam \\"the man\\" Lee"');
    });

    it('doubles a backslash in the query', async () => {
      callGraphAPI.mockResolvedValue({ value: [] });

      await handleSearchPeople({ query: 'a\\b' });

      const [, , , , params] = callGraphAPI.mock.calls[0];
      expect(params.$search).toBe('"a\\\\b"');
    });

    it('quotes a plain query unchanged', async () => {
      callGraphAPI.mockResolvedValue({ value: [] });

      await handleSearchPeople({ query: 'jane' });

      const [, , , , params] = callGraphAPI.mock.calls[0];
      expect(params.$search).toBe('"jane"');
    });
  });
});

// #274: manage-contact delete dryRun names the contact and deletes nothing.
describe('handleDeleteContact dryRun', () => {
  const writeCalls = () =>
    callGraphAPI.mock.calls.filter(([, method]) => method !== 'GET');

  it('names the contact that would be deleted, without deleting it', async () => {
    callGraphAPI.mockResolvedValue(mockContact);

    const result = await handleDeleteContact({ id: 'contact-1', dryRun: true });

    expect(writeCalls()).toEqual([]);
    expect(callGraphAPI).toHaveBeenCalledWith(
      mockAccessToken,
      'GET',
      'me/contacts/contact-1',
      null,
      expect.objectContaining({
        $select: expect.stringContaining('displayName'),
      })
    );
    const text = result.content[0].text;
    expect(text).toMatch(/^DRY RUN — nothing was changed\./);
    expect(text).toContain(
      "Deletes contact 'John Smith' (john@example.com; Acme Corp)."
    );
    expect(text).toContain("doesn't go to Deleted Items");
    expect(result._meta).toMatchObject({
      dryRun: true,
      contactId: 'contact-1',
    });
  });

  it('a failed read is a visible error and still deletes nothing', async () => {
    callGraphAPI.mockRejectedValue(
      new Error('API call failed with status 404: not found')
    );

    const result = await handleDeleteContact({ id: 'missing', dryRun: true });

    expect(result.isError).toBe(true);
    expect(writeCalls()).toEqual([]);
  });

  it('the tool passes dryRun through and describes it', async () => {
    callGraphAPI.mockResolvedValue({ displayName: 'No Email' });
    const tool = contactsTools.find((t) => t.name === 'manage-contact');
    expect(tool.inputSchema.properties.dryRun.type).toBe('boolean');
    expect(tool.inputSchema.properties.dryRun.description).toMatch(
      /^Preview only/
    );
    expect(tool.description).not.toMatch(/permanently removes/);

    const result = await tool.handler({
      action: 'delete',
      id: 'contact-2',
      dryRun: true,
    });

    expect(writeCalls()).toEqual([]);
    expect(result.content[0].text).toContain("Deletes contact 'No Email'.");
  });
});

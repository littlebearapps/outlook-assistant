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

    expect(result.content[0].text).toMatch(
      /^Search query is required\.\n\nNext step: .*query/
    );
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

    expect(result.content[0].text).toMatch(
      /^Contact ID is required\.\n\nNext step: .*manage-contact action=list/
    );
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

    expect(result.content[0].text).toMatch(
      /^Contact ID is required\.\n\nNext step: .*manage-contact action=list/
    );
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

    it('sends firstName next to displayName, and no other name (#533)', async () => {
      await handleUpdateContact({
        id: 'contact-1',
        displayName: 'J. R. Doe',
        firstName: 'Jane',
      });
      expect(patchBody()).toEqual({
        displayName: 'J. R. Doe',
        givenName: 'Jane',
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

  describe('email alone replaces only the first address (#508)', () => {
    const WORK = { name: 'Jane Smith', address: 'jane@work.example' };
    const HOME = { name: 'Jane at home', address: 'jane@home.example' };
    const CLUB = { name: 'Club', address: 'jane@club.example' };
    const NEW = 'jane@new.example';

    /** Answer the read with `current`, and the PATCH with what it was sent. */
    function contactWith(current) {
      callGraphAPI.mockImplementation((_token, method, _path, body) =>
        Promise.resolve(
          method === 'GET'
            ? {
                id: 'contact-1',
                '@odata.etag': 'W/"v1"',
                emailAddresses: current,
              }
            : { ...mockContact, ...body }
        )
      );
    }
    const writes = () =>
      callGraphAPI.mock.calls.filter(([, method]) => method !== 'GET');
    const sent = () => writes()[0][3];
    const update = async (fields) => {
      const result = await handleUpdateContact({ id: 'contact-1', ...fields });
      return { ...result, text: result.content[0].text };
    };

    it('keeps the other addresses, with their names, in order', async () => {
      contactWith([WORK, HOME, CLUB]);
      const { text, isError } = await update({ email: NEW });

      expect(isError).toBeUndefined();
      expect(callGraphAPI.mock.calls[0]).toEqual([
        mockAccessToken,
        'GET',
        'me/contacts/contact-1',
        null,
        { $select: 'emailAddresses' },
      ]);
      expect(sent()).toEqual({
        emailAddresses: [{ name: 'Jane Smith', address: NEW }, HOME, CLUB],
      });
      expect(text).toContain(
        '**Email addresses**: jane@new.example replaced jane@work.example as the first address. Kept: jane@home.example, jane@club.example.'
      );
    });

    it('drops a name made from the old address', async () => {
      contactWith([
        { name: 'Jane (Jane@Work.example)', address: 'jane@work.example' },
        HOME,
      ]);
      await update({ email: NEW });
      expect(sent().emailAddresses).toEqual([{ address: NEW }, HOME]);
    });

    it('says so when there was no other address', async () => {
      contactWith([WORK]);
      const { text } = await update({ email: NEW });
      expect(sent().emailAddresses).toEqual([
        { name: 'Jane Smith', address: NEW },
      ]);
      expect(text).toContain(
        'jane@new.example replaced jane@work.example, the only address.'
      );
    });

    it('adds the address to a contact with none', async () => {
      contactWith([]);
      const { text } = await update({ email: NEW });
      expect(sent().emailAddresses).toEqual([{ address: NEW }]);
      expect(text).toContain(
        'jane@new.example was added; the contact had no address.'
      );
    });

    it('moves an address already on the contact to the front, losing none', async () => {
      contactWith([WORK, HOME, CLUB]);
      const { text } = await update({ email: 'JANE@Club.example' });
      expect(sent().emailAddresses).toEqual([
        { name: 'Club', address: 'JANE@Club.example' },
        WORK,
        HOME,
      ]);
      expect(text).toContain(
        'JANE@Club.example was already on the contact and is now the first address. Kept: jane@work.example, jane@home.example.'
      );
    });

    it('changes nothing else when it is already the first address', async () => {
      contactWith([WORK, HOME]);
      const { text } = await update({ email: ' Jane@Work.example ' });
      expect(sent().emailAddresses).toEqual([
        { name: 'Jane Smith', address: 'Jane@Work.example' },
        HOME,
      ]);
      expect(text).toContain(
        'Jane@Work.example was already the first address. Kept: jane@home.example.'
      );
    });

    it.each([[undefined], [null], ['']])(
      'keeps an entry with a name but no address (%j), and does not count it as the first address',
      async (address) => {
        const nameOnly = { name: 'Reception', address };
        contactWith([nameOnly, WORK, HOME]);
        const { text } = await update({ email: NEW });
        expect(sent().emailAddresses).toEqual([
          { name: 'Jane Smith', address: NEW },
          nameOnly,
          HOME,
        ]);
        expect(text).toContain(
          'replaced jane@work.example as the first address. Kept: "Reception" (a name with no address), jane@home.example.'
        );
      }
    );

    it('adds the address when every entry is only a name', async () => {
      contactWith([{ name: 'Reception' }]);
      const { text } = await update({ email: NEW });
      expect(sent().emailAddresses).toEqual([
        { address: NEW },
        { name: 'Reception' },
      ]);
      expect(text).toContain(
        'jane@new.example was added; the contact had no address. Kept: "Reception" (a name with no address).'
      );
    });

    it('sends the other fields in the same write', async () => {
      contactWith([WORK, HOME]);
      const result = await update({ email: NEW, jobTitle: 'CTO' });
      expect(writes()).toHaveLength(1);
      expect(sent()).toEqual({
        emailAddresses: [{ name: 'Jane Smith', address: NEW }, HOME],
        jobTitle: 'CTO',
      });
      expect(result._meta.updatedFields).toEqual(['emails', 'jobTitle']);
    });

    it('keeps a second entry with the same address', async () => {
      const again = { name: 'Reception', address: NEW.toUpperCase() };
      contactWith([WORK, { address: NEW }, again]);
      await update({ email: NEW });
      expect(sent().emailAddresses).toEqual([{ address: NEW }, WORK, again]);
    });

    it('writes nothing without a version to hold the write to', async () => {
      callGraphAPI.mockResolvedValue({ emailAddresses: [WORK, HOME] });
      const { isError, text } = await update({ email: NEW });
      expect(isError).toBe(true);
      expect(text).toMatch(/^Nothing was changed.*gave no version/);
      expect(writes()).toEqual([]);
    });

    it('never writes over a newer edit', async () => {
      callGraphAPI.mockImplementation(async (_token, method) => {
        if (method === 'GET') {
          return { '@odata.etag': 'W/"v1"', emailAddresses: [WORK, HOME] };
        }
        throw Object.assign(new Error('API call failed with status 412: {}'), {
          status: 412,
        });
      });
      const { isError, text } = await update({ email: NEW });
      expect(writes()[0].slice(4)).toEqual([{}, { 'If-Match': 'W/"v1"' }]);
      expect(isError).toBe(true);
      expect(text).toMatch(/changed somewhere else.*nothing was changed/);
      expect(text).toContain('Next step:');
    });

    it('writes nothing when the read fails', async () => {
      callGraphAPI.mockRejectedValue(
        Object.assign(new Error('API call failed with status 503: secret'), {
          status: 503,
        })
      );
      const { text, isError } = await update({ email: NEW, jobTitle: 'CTO' });
      expect(isError).toBe(true);
      expect(text).toMatch(
        /^Nothing was changed: the contact's current email addresses couldn't be read \(503 ServiceUnavailable\)\.\n\nNext step: /
      );
      expect(text).not.toContain('secret');
      expect(writes()).toEqual([]);
    });

    it('points a stale ID at the contact list', async () => {
      callGraphAPI.mockRejectedValue(
        Object.assign(new Error('API call failed with status 404: x'), {
          status: 404,
        })
      );
      const { text } = await update({ email: NEW });
      expect(text).toMatch(/Take a current contact ID/);
      expect(writes()).toEqual([]);
    });

    it.each([[undefined], [null], ['x']])(
      'writes nothing when Graph answers without the list (%j)',
      async (current) => {
        contactWith(current);
        const { text, isError } = await update({ email: NEW });
        expect(isError).toBe(true);
        expect(text).toMatch(/^Nothing was changed: .*\n\nNext step: /s);
        expect(writes()).toEqual([]);
      }
    );

    it.each([[''], ['  ']])(
      'refuses a blank email (%j) rather than clearing the addresses',
      async (email) => {
        const { text, isError } = await update({ email, jobTitle: 'CTO' });
        expect(isError).toBe(true);
        expect(text).toMatch(/`email` is blank.*nothing was changed/s);
        expect(text).toMatch(/Next step: .*`emails: \[\]`/s);
        expect(ensureAuthenticated).not.toHaveBeenCalled();
        expect(callGraphAPI).not.toHaveBeenCalled();
      }
    );
  });

  describe('emails replaces the whole list (#508)', () => {
    const update = async (fields) => {
      callGraphAPI.mockResolvedValue(mockContact);
      const result = await handleUpdateContact({ id: 'contact-1', ...fields });
      return result.content[0].text;
    };
    const sent = () =>
      callGraphAPI.mock.calls[0][3].emailAddresses.map((e) => e.address);

    it('says every earlier address was replaced, without a read', async () => {
      const text = await update({
        emails: ['a@example.invalid', 'b@example.invalid'],
      });
      expect(callGraphAPI).toHaveBeenCalledTimes(1);
      expect(callGraphAPI.mock.calls[0][1]).toBe('PATCH');
      expect(text).toContain(
        '**Email addresses**: the whole list was replaced with a@example.invalid, b@example.invalid. Any other address the contact had was removed.'
      );
    });

    it('says the addresses were removed for an empty list', async () => {
      expect(await update({ emails: [] })).toContain(
        '**Email addresses**: every address was removed.'
      );
    });

    it('sends an address given twice once, ignoring case', async () => {
      await update({
        email: 'a@example.invalid',
        emails: ['A@example.invalid', 'b@example.invalid', 'B@Example.invalid'],
      });
      expect(sent()).toEqual(['a@example.invalid', 'b@example.invalid']);
    });

    it('ignores a blank email next to emails', async () => {
      await update({ email: '', emails: ['b@example.invalid'] });
      expect(sent()).toEqual(['b@example.invalid']);
    });

    it('says nothing about addresses when none was passed', async () => {
      expect(await update({ jobTitle: 'CTO' })).not.toContain(
        '**Email addresses**'
      );
    });
  });

  it('describes what email and emails do to the other addresses (#508)', () => {
    const tool = contactsTools.find((t) => t.name === 'manage-contact');
    const { email, emails } = tool.inputSchema.properties;
    expect(tool.description).toMatch(
      /`email` replaces the first address and keeps the others; `emails` replaces them all/
    );
    expect(email.description).toMatch(
      /On update, replaces only the first address and keeps the others/
    );
    expect(emails.description).toMatch(
      /On update, replaces every address the contact has/
    );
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

    expect(result.content[0].text).toMatch(
      /^Contact ID is required\.\n\nNext step: .*manage-contact action=list/
    );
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

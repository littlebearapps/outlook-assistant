/**
 * #533: an update changes only the name fields it is given. Creating a contact
 * still splits a display name into first and last name.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const { callGraphAPI } = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');

const dispatch = createRequestHandler(TOOLS);

const JANE = {
  id: 'c1',
  displayName: 'Jane Smith',
  givenName: 'Jane',
  surname: 'Smith',
};

/** One manage-contact call through the dispatcher, and what it wrote. */
async function run(args) {
  const result = await dispatch({
    method: 'tools/call',
    params: { name: 'manage-contact', arguments: args },
    id: 1,
  });
  const writes = callGraphAPI.mock.calls
    .filter(([, method]) => method !== 'GET')
    .map(([, , , body]) => body);
  return { ...result, text: result.content[0].text, writes };
}
const update = (fields) => run({ action: 'update', id: 'c1', ...fields });

/**
 * Answer a write with the whole contact as stored afterwards. As measured on a
 * personal account: a first name, last name or company sent without a display
 * name makes Outlook rebuild it from the first and last name.
 */
function outlookHolds(contact) {
  callGraphAPI.mockImplementation((_token, method, _path, body, query) => {
    if (method === 'GET') {
      const asked = query.$select.split(',').map((f) => [f, contact[f]]);
      return Promise.resolve({
        '@odata.etag': 'W/"v1"',
        ...Object.fromEntries(asked),
      });
    }
    if (method === 'POST') return Promise.resolve({ id: 'new', ...body });
    const after = { ...contact, ...body };
    const rebuilds = ['givenName', 'surname', 'companyName'].some(
      (field) => field in body
    );
    if (rebuilds && !('displayName' in body)) {
      after.displayName = [after.givenName, after.surname]
        .filter(Boolean)
        .join(' ');
    }
    return Promise.resolve(after);
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('token');
  outlookHolds(JANE);
});

afterEach(() => {
  console.error.mockRestore();
});

describe('update sends only the name fields it is given', () => {
  test.each([
    'Dr Jane Smith',
    'Smith Holdings Pty Ltd',
    'Mary Ann Jones',
    'Team Lead',
    'Cher',
    'Cher ',
  ])('displayName "%s" alone', async (displayName) => {
    const { writes, _meta } = await update({ displayName });
    expect(writes).toEqual([{ displayName }]);
    expect(_meta.updatedFields).toEqual(['displayName']);
  });

  test.each([
    [{ firstName: 'Ann' }, { givenName: 'Ann' }],
    [{ lastName: 'Lee' }, { surname: 'Lee' }],
    [
      { firstName: 'Ann', lastName: 'Lee' },
      { givenName: 'Ann', surname: 'Lee' },
    ],
    [
      { displayName: 'J. R. Doe', firstName: 'Jane' },
      { displayName: 'J. R. Doe', givenName: 'Jane' },
    ],
    [
      { displayName: 'J. R. Doe', lastName: 'Doe' },
      { displayName: 'J. R. Doe', surname: 'Doe' },
    ],
    [
      { displayName: 'Dr Ann Lee', firstName: 'Ann', lastName: 'Lee' },
      { displayName: 'Dr Ann Lee', givenName: 'Ann', surname: 'Lee' },
    ],
    // "" clears a name; null counts as left out
    [
      { displayName: 'Acme Pty Ltd', firstName: '', lastName: '' },
      { displayName: 'Acme Pty Ltd', givenName: '', surname: '' },
    ],
    [
      { displayName: 'Dr Jane Smith', firstName: null, lastName: null },
      { displayName: 'Dr Jane Smith' },
    ],
  ])('%j', async (fields, body) => {
    const { writes, _meta } = await update(fields);
    expect(writes).toEqual([body]);
    expect(_meta.updatedFields).toEqual(
      Object.keys(fields).filter((field) => fields[field] !== null)
    );
  });

  test('every field sent is listed', async () => {
    const { writes, _meta } = await update({
      displayName: 'Dr Jane Smith',
      emails: ['jane@example.invalid'],
      mobilePhone: '1',
      companyName: 'Acme',
      jobTitle: 'Chef',
      notes: 'n',
    });
    expect(writes).toEqual([
      {
        displayName: 'Dr Jane Smith',
        emailAddresses: [{ address: 'jane@example.invalid' }],
        mobilePhone: '1',
        companyName: 'Acme',
        jobTitle: 'Chef',
        personalNotes: 'n',
      },
    ]);
    expect(_meta.updatedFields).toEqual([
      'displayName',
      'emails',
      'mobilePhone',
      'companyName',
      'jobTitle',
      'notes',
    ]);
  });
});

describe('a display name Outlook would lose is read and sent back', () => {
  const ONLY_NAME = { id: 'c1', displayName: 'Acme', givenName: null };
  const CUSTOM = { ...JANE, displayName: 'Dr Jane Smith (Acme)' };
  const EMAILS = [
    { name: 'Work', address: 'jane@example.invalid' },
    { name: 'Home', address: 'home@example.invalid' },
  ];
  const calls = (wanted) =>
    callGraphAPI.mock.calls.filter(([, method]) => method === wanted);

  test.each([
    ['a company, with only a display name', ONLY_NAME, { companyName: 'B' }],
    ['a company, with a custom name', CUSTOM, { companyName: 'B' }],
    ['a company cleared', CUSTOM, { companyName: '' }],
    ['the only other name cleared', ONLY_NAME, { lastName: '' }],
    [
      'a last name cleared that was the only one',
      { ...ONLY_NAME, surname: 'Acme' },
      { lastName: '' },
    ],
    [
      'a first name cleared that was the only one',
      { ...ONLY_NAME, givenName: 'Acme' },
      { firstName: ' ', companyName: 'B' },
    ],
  ])('%s', async (_label, contact, fields) => {
    outlookHolds(contact);
    const { text, writes, _meta } = await update(fields);
    const { displayName } = contact;
    expect(text).toContain(`### ${displayName}\n`);
    expect(text).toContain('**Display name**: kept as it was.\n');
    const [sent] = writes;
    expect(writes).toHaveLength(1);
    expect(sent.displayName).toBe(displayName);
    expect(calls('GET')).toHaveLength(1);
    // Held to the version read, so a newer edit is never undone
    expect(calls('PATCH')[0].slice(4)).toEqual([{}, { 'If-Match': 'W/"v1"' }]);
    // Every field sent, the kept name included
    expect(Object.keys(sent)).toHaveLength(Object.keys(fields).length + 1);
    expect(_meta.updatedFields).toEqual([
      'displayName',
      ...Object.keys(fields),
    ]);
  });

  test('with `email`, in the same read', async () => {
    outlookHolds({ ...CUSTOM, emailAddresses: EMAILS });
    const { writes, _meta } = await update({
      email: 'new@example.invalid',
      companyName: 'B',
    });
    expect(calls('GET').map(([, , , , query]) => query)).toEqual([
      { $select: 'emailAddresses,displayName' },
    ]);
    expect(writes).toEqual([
      {
        displayName: CUSTOM.displayName,
        companyName: 'B',
        emailAddresses: [
          { name: 'Work', address: 'new@example.invalid' },
          EMAILS[1],
        ],
      },
    ]);
    expect(_meta.updatedFields).toEqual([
      'displayName',
      'emails',
      'companyName',
    ]);
  });

  test.each([
    [{ companyName: 'B', displayName: 'C' }],
    [{ companyName: 'B', lastName: 'Doe' }],
    [{ firstName: 'Ann' }],
    [{ firstName: '', lastName: '' }],
    [{ firstName: '', lastName: 'Doe' }],
    [{ jobTitle: 'Chef', emails: [] }],
  ])('%j needs no read', async (fields) => {
    await update(fields);
    expect(calls('GET')).toEqual([]);
    expect(calls('PATCH')[0]).toHaveLength(4);
  });

  test('a cleared last name leaves the first one to rebuild from', async () => {
    outlookHolds(CUSTOM);
    const { text, writes } = await update({ lastName: '' });
    expect(writes).toEqual([{ surname: '' }]);
    expect(text).toContain('**Display name**: now Jane. ');
  });

  test('a contact with no names at all has nothing to keep', async () => {
    outlookHolds({ id: 'c1', displayName: '', givenName: null, surname: null });
    const { text, writes, isError } = await update({ companyName: 'B' });
    expect(isError).toBeUndefined();
    expect(writes).toEqual([{ companyName: 'B' }]);
    expect(text).not.toContain('now blank');
  });

  test.each([
    [
      'the read fails',
      () =>
        Promise.reject(
          Object.assign(new Error('API call failed with status 503: x'), {
            status: 503,
          })
        ),
      /^Nothing was changed: the contact's current display name couldn't be read \(503.*\n\nNext step: /,
    ],
    [
      'the name is missing from it',
      () => Promise.resolve({ '@odata.etag': 'W/"v1"' }),
      /^Nothing was changed: the contact's current display name couldn't be read, so it couldn't be kept\.\n\nNext step: /,
    ],
    [
      'it has no version',
      () => Promise.resolve({ displayName: 'Acme' }),
      /^Nothing was changed: .*no version.*display name couldn't be ruled out\.\n\nNext step: .*`displayName`/,
    ],
  ])('nothing is written when %s', async (_label, answer, message) => {
    callGraphAPI.mockImplementation(answer);
    const { text, isError, writes } = await update({ companyName: 'B' });
    expect(isError).toBe(true);
    expect(text).toMatch(message);
    expect(writes).toEqual([]);
  });

  test('a newer edit wins', async () => {
    callGraphAPI
      .mockResolvedValueOnce({ displayName: 'Acme', '@odata.etag': 'W/"v1"' })
      .mockRejectedValueOnce(
        Object.assign(new Error('API call failed with status 412: x'), {
          status: 412,
          graphCode: 'ErrorIrresolvableConflict',
        })
      );
    const { text, isError } = await update({ companyName: 'B' });
    expect(isError).toBe(true);
    expect(text).toMatch(/^Contact not updated: it was changed somewhere else/);
  });
});

describe('the result says what happened to the names that were not passed', () => {
  const CUSTOM = { ...JANE, displayName: 'Dr Jane Smith (Acme)' };
  const REBUILT =
    'Outlook rebuilds it from the first and last name when either of them changes; to keep a different one, pass `displayName` in the same call.';

  test.each([
    [{ lastName: 'Doe' }, 'Jane Doe'],
    [{ firstName: 'Janet' }, 'Janet Smith'],
    [{ firstName: 'Janet', companyName: 'Acme' }, 'Janet Smith'],
    [{ firstName: '', lastName: '' }, 'blank'],
  ])('%j without a display name', async (fields, now) => {
    outlookHolds(CUSTOM);
    const { text, isError } = await update(fields);
    expect(isError).toBeUndefined();
    expect(text).toContain(`**Display name**: now ${now}. ${REBUILT}\n`);
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
  });

  test('a display name passed with them is the one that stays', async () => {
    outlookHolds(CUSTOM);
    const { text } = await update({
      displayName: 'Dr Jane Doe (Acme)',
      lastName: 'Doe',
      companyName: 'Acme Pty Ltd',
    });
    expect(text).toContain('### Dr Jane Doe (Acme)');
    expect(text).not.toMatch(/\*\*(Display name|Names)\*\*/);
  });

  test.each([
    [
      { displayName: 'Ann Lee' },
      'the first name is still Jane and the last name is still Smith; pass `firstName` and `lastName` to change them.',
    ],
    [
      { displayName: 'Jane Doe' },
      'the last name is still Smith; pass `lastName` to change it.',
    ],
    [
      { displayName: 'Ann Lee', lastName: 'Lee' },
      'the first name is still Jane; pass `firstName` to change it.',
    ],
    // Part of a longer name is another name
    [
      { displayName: 'Janet Smith-Jones' },
      'the first name is still Jane and the last name is still Smith; pass `firstName` and `lastName` to change them.',
    ],
  ])('%j leaves another name behind', async (fields, note) => {
    expect((await update(fields)).text).toContain(`**Names**: ${note}\n`);
  });

  test.each([
    { displayName: 'Dr Jane Smith' },
    { displayName: 'SMITH, Jane (Acme)' },
    { displayName: 'Jane Doe', lastName: 'Doe' },
    { displayName: 'Acme', firstName: '', lastName: '' },
    { jobTitle: 'Chef' },
    { emails: ['jane@example.invalid'] },
  ])('nothing is said for %j', async (fields) => {
    expect((await update(fields)).text).not.toMatch(
      /\*\*(Display name|Names)\*\*/
    );
  });

  test('names of several words, accents and punctuation', async () => {
    outlookHolds({ id: 'c1', givenName: 'J.R.', surname: "O'Brien Müller" });
    expect(
      (await update({ displayName: "Dr J.R. O'Brien Mu\u0308ller" })).text
    ).not.toContain('**Names**');
  });

  test('nothing is said about names the reply does not have', async () => {
    callGraphAPI.mockResolvedValue({ id: 'c1' });
    for (const fields of [{ displayName: 'Acme' }, { lastName: 'Doe' }]) {
      expect((await update(fields)).text).not.toMatch(
        /\*\*(Display name|Names)\*\*/
      );
    }
  });
});

test.each([
  [
    { displayName: 'Mary Ann Jones' },
    { displayName: 'Mary Ann Jones', givenName: 'Mary', surname: 'Ann Jones' },
  ],
  [{ displayName: 'Cher' }, { displayName: 'Cher' }],
  [
    { email: ' ann@example.com ' },
    {
      displayName: 'ann@example.com',
      emailAddresses: [expect.objectContaining({ name: 'ann@example.com' })],
    },
  ],
  [{ displayName: '  Cher  ' }, { displayName: 'Cher' }],
  [
    { displayName: 'Ann  Example' },
    { displayName: 'Ann  Example', givenName: 'Ann', surname: 'Example' },
  ],
  [
    { displayName: ' Ann\tvan\u00a0  Lee\n' },
    {
      displayName: 'Ann\tvan\u00a0  Lee',
      givenName: 'Ann',
      surname: 'van Lee',
    },
  ],
  [
    { firstName: ' Ann ', lastName: ' Lee ' },
    { displayName: 'Ann Lee', givenName: 'Ann', surname: 'Lee' },
  ],
  [
    { displayName: '  ', email: 'ann@example.com' },
    {
      displayName: 'ann@example.com',
      emailAddresses: [{ address: 'ann@example.com', name: 'ann@example.com' }],
    },
  ],
  [
    { displayName: 'Dr Jane Smith', firstName: 'Jane', lastName: 'Smith' },
    { displayName: 'Dr Jane Smith', givenName: 'Jane', surname: 'Smith' },
  ],
  [
    { firstName: 'Ann', lastName: 'Lee' },
    { displayName: 'Ann Lee', givenName: 'Ann', surname: 'Lee' },
  ],
])('create still splits or joins the name: %j', async (fields, body) => {
  const { writes } = await run({ action: 'create', ...fields });
  expect(writes).toEqual([body]);
});

test('the parameters say what happens to the other names', () => {
  const { displayName, firstName, lastName, companyName } = TOOLS.find(
    (tool) => tool.name === 'manage-contact'
  ).inputSchema.properties;
  expect(displayName.description).toMatch(
    /On update, `firstName` and `lastName` stay as they are/
  );
  expect(firstName.description).toMatch(/On create without `displayName`/);
  expect(companyName.description).not.toMatch(/display name/);
  expect(firstName.description).toMatch(/unless it clears the only one/);
  for (const { description } of [firstName, lastName]) {
    expect(description).toMatch(
      /A change without `displayName` makes Outlook rebuild the display name/
    );
  }
});

describe('blank contact addresses (#608)', () => {
  const first = 'ann@example.com';
  const second = 'home@example.com';

  test.each([
    { email: '  ' },
    { emails: [''] },
    { email: '\t', emails: ['', ' \u00a0'] },
  ])(
    'create without a name or address refuses %j before sign-in',
    async (fields) => {
      const result = await run({ action: 'create', ...fields });
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(
        /^At least displayName, firstName\/lastName, email, or emails is required\.\n\nNext step: /
      );
      expect(ensureAuthenticated).not.toHaveBeenCalled();
      expect(callGraphAPI).not.toHaveBeenCalled();
    }
  );

  test('create uses the first real address for the name and skips blanks', async () => {
    const { writes } = await run({
      action: 'create',
      email: ' ',
      emails: ['', first, '\t', second],
    });
    expect(writes).toEqual([
      {
        displayName: first,
        emailAddresses: [
          { address: first, name: first },
          { address: second, name: first },
        ],
      },
    ]);
  });

  test('create with only a name omits blank addresses', async () => {
    const { writes } = await run({
      action: 'create',
      displayName: 'Ann',
      email: ' ',
      emails: [''],
    });
    expect(writes).toEqual([{ displayName: 'Ann' }]);
  });

  test('update skips blanks and keeps the primary address first', async () => {
    const { writes, text } = await update({
      email: first,
      emails: [' ', second, ''],
    });
    expect(writes).toEqual([
      { emailAddresses: [{ address: first }, { address: second }] },
    ]);
    expect(text).toContain(`${first}, ${second}.`);
  });

  test('a list of blanks cannot clear saved addresses or change other fields', async () => {
    const result = await update({ emails: ['', '  '], jobTitle: 'Cook' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^Next step: .*emails: \[\]/m);
    expect(ensureAuthenticated).not.toHaveBeenCalled();
    expect(callGraphAPI).not.toHaveBeenCalled();
  });

  test('an empty array still clears saved addresses', async () => {
    const { writes } = await update({ emails: [] });
    expect(writes).toEqual([{ emailAddresses: [] }]);
  });
});

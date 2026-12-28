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
  callGraphAPI.mockImplementation((_token, method, _path, body) => {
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

describe('the result says what happened to the names that were not passed', () => {
  const CUSTOM = { ...JANE, displayName: 'Dr Jane Smith (Acme)' };
  const REBUILT =
    'Outlook rebuilds it from the first and last name when either of them or the company changes; to keep a different one, pass `displayName` in the same call.';

  test.each([
    [{ lastName: 'Doe' }, 'Jane Doe'],
    [{ firstName: 'Janet' }, 'Janet Smith'],
    [{ companyName: 'Acme Pty Ltd' }, 'Jane Smith'],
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
  ])('%j leaves another name behind', async (fields, note) => {
    expect((await update(fields)).text).toContain(`**Names**: ${note}\n`);
  });

  test.each([
    { displayName: 'Dr Jane Smith' },
    { displayName: 'Jane Doe', lastName: 'Doe' },
    { displayName: 'Acme', firstName: '', lastName: '' },
    { jobTitle: 'Chef' },
    { emails: ['jane@example.invalid'] },
  ])('nothing is said for %j', async (fields) => {
    expect((await update(fields)).text).not.toMatch(
      /\*\*(Display name|Names)\*\*/
    );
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
  for (const { description } of [firstName, lastName, companyName]) {
    expect(description).toMatch(
      /A change without `displayName` makes Outlook rebuild the display name/
    );
  }
});

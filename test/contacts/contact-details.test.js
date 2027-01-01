/**
 * #538: a contact read shows every field that is filled in and the whole
 * notes, and lists show the job title and company. Graph is a stub that
 * returns only the fields in `$select`, as the real one does.
 */
jest.mock('../../utils/graph-api');
jest.mock('../../auth');

const {
  callGraphAPI,
  callGraphAPIPaginated,
} = require('../../utils/graph-api');
const { ensureAuthenticated } = require('../../auth');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');

const dispatch = createRequestHandler(TOOLS);

/** Every contact property a person can fill in (Graph v1.0), with a value. */
const EVERYTHING = {
  title: 'v-title',
  givenName: 'v-givenName',
  middleName: 'v-middleName',
  surname: 'v-surname',
  generation: 'v-generation',
  nickName: 'v-nickName',
  initials: 'v-initials',
  fileAs: 'v-fileAs',
  yomiGivenName: 'v-yomiGivenName',
  yomiSurname: 'v-yomiSurname',
  yomiCompanyName: 'v-yomiCompanyName',
  emailAddresses: [
    { name: 'Dr Jane Smith', address: 'jane@example.invalid' },
    { name: 'Jane at home', address: 'home@example.invalid' },
    { name: 'Club secretary' },
  ],
  imAddresses: ['v-im-1', 'v-im-2'],
  mobilePhone: 'v-mobilePhone',
  businessPhones: ['v-work-1', 'v-work-2'],
  homePhones: ['v-home-1', 'v-home-2'],
  jobTitle: 'v-jobTitle',
  companyName: 'v-companyName',
  department: 'v-department',
  officeLocation: 'v-officeLocation',
  profession: 'v-profession',
  manager: 'v-manager',
  assistantName: 'v-assistantName',
  businessHomePage: 'v-businessHomePage',
  businessAddress: {
    street: 'v-b-street',
    city: 'v-b-city',
    state: 'v-b-state',
    postalCode: 'v-b-postalCode',
    countryOrRegion: 'v-b-country',
  },
  homeAddress: { street: 'v-h-street' },
  otherAddress: { countryOrRegion: 'v-o-country' },
  birthday: '1974-07-22',
  spouseName: 'v-spouseName',
  children: ['v-child-1', 'v-child-2'],
  categories: ['v-category-1', 'v-category-2'],
  personalNotes: 'v-personalNotes',
  createdDateTime: '2026-01-02T03:04:05Z',
  lastModifiedDateTime: '2026-06-07T08:09:10Z',
};

// The two instants are shown in Melbourne time. Birthdays stay dates (#587).
const DISPLAYED = {
  ...EVERYTHING,
  createdDateTime: '2 Jan 2026, 2:04 pm GMT+11:00',
  lastModifiedDateTime: '7 June 2026, 6:09 pm GMT+10:00',
};

const FULL = { id: 'c1', displayName: 'Dr Jane Smith', ...EVERYTHING };

/** What Graph leaves in: the fields asked for, or all of them. */
const selected = (contact, query) =>
  query?.$select
    ? Object.fromEntries(
        query.$select
          .split(',')
          .filter((field) => field in contact)
          .map((field) => [field, contact[field]])
      )
    : contact;

function graphHolds(...contacts) {
  callGraphAPI.mockImplementation((_token, method, path, body, query) =>
    Promise.resolve(
      method !== 'GET' || path.startsWith('me/contacts/')
        ? selected(contacts[0], query)
        : { value: contacts.map((contact) => selected(contact, query)) }
    )
  );
  callGraphAPIPaginated.mockImplementation((_token, _method, _path, query) =>
    Promise.resolve({
      value: contacts.map((contact) => selected(contact, query)),
      hasMore: false,
    })
  );
}

async function run(args) {
  const result = await dispatch({
    method: 'tools/call',
    params: { name: 'manage-contact', arguments: args },
    id: 1,
  });
  return { ...result, text: result.content[0].text };
}
const get = () => run({ action: 'get', id: 'c1' });

/** The four calls that print whole contacts without the whole notes. */
const SHORT = [
  ['list', { action: 'list', outputVerbosity: 'full' }],
  // "@" alone in part of an address: matched locally
  [
    'search, matched locally',
    { action: 'search', query: '@example.invalid', outputVerbosity: 'full' },
  ],
  ['search', { action: 'search', query: 'Jane', outputVerbosity: 'full' }],
  ['create', { action: 'create', displayName: 'Dr Jane Smith' }],
  ['update', { action: 'update', id: 'c1', jobTitle: 'v-jobTitle' }],
];

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  ensureAuthenticated.mockResolvedValue('token');
  graphHolds(FULL);
});

afterEach(() => {
  console.error.mockRestore();
});

/** Every string inside a value. */
const strings = (value) =>
  typeof value === 'string'
    ? [value]
    : Object.values(value).flatMap((item) => strings(item));

describe('get shows every field that is filled in', () => {
  test.each(Object.keys(EVERYTHING))('%s', async (field) => {
    const { text } = await get();
    for (const value of strings(DISPLAYED[field])) {
      expect(text).toContain(value);
    }
  });

  test('in one request', async () => {
    await get();
    expect(callGraphAPI).toHaveBeenCalledTimes(1);
  });

  test('every number of a kind, in the stored order', async () => {
    expect((await get()).text).toContain(
      '**Phone**: Mobile: v-mobilePhone | Work: v-work-1, v-work-2 | Home: v-home-1, v-home-2'
    );
  });

  test('an entry with only a name says it has no address', async () => {
    expect((await get()).text).toContain(
      '**Email**: jane@example.invalid, home@example.invalid ("Jane at home"), "Club secretary" (a name with no address)'
    );
  });

  test('only a name that repeats the address or the heading is left out', async () => {
    const entry = (name, n) => ({ name, address: `j${n}@example.invalid` });
    graphHolds({
      ...FULL,
      emailAddresses: [
        entry('j1@example.invalid', 1),
        entry('Dr Jane Smith', 2),
        entry('Dr Jane Smith (j3@example.invalid)', 3),
        entry('j4@example.invalid (j4@example.invalid)', 4),
        entry('Accounts (j5@example.invalid)', 5),
        entry('dr jane smith', 6),
        { address: 'j7@example.invalid' },
      ],
    });
    expect((await get()).text).toContain(
      '**Email**: j1@example.invalid, j2@example.invalid, j3@example.invalid, j4@example.invalid, j5@example.invalid ("Accounts (j5@example.invalid)"), j6@example.invalid ("dr jane smith"), j7@example.invalid\n'
    );
  });

  test('a birthday is a date, whatever time Graph gives it', async () => {
    graphHolds({ ...FULL, birthday: '1974-07-22T11:59:00Z' });
    expect((await get()).text).toContain('**Birthday**: 1974-07-22\n');
  });

  test('an address of several lines, on one line', async () => {
    graphHolds({
      ...FULL,
      businessAddress: {
        street: 'Level 3\r\n12 Main St',
        postalCode: '3000',
        countryOrRegion: 'Australia',
      },
    });
    expect((await get()).text).toContain(
      '**Business Address**: Level 3, 12 Main St, 3000, Australia\n'
    );
  });

  test('empty fields leave no line', async () => {
    const emptyOf = (value) => {
      if (Array.isArray(value)) return [];
      return typeof value === 'object' ? {} : null;
    };
    const empty = Object.fromEntries(
      Object.entries(EVERYTHING).map(([key, value]) => [key, emptyOf(value)])
    );
    graphHolds({ id: 'c1', displayName: 'Acme', ...empty });
    expect((await get()).text.trim()).toBe(
      '# Contact Details\n\n### Acme\n*ID: `c1`*'
    );
  });
});

describe('notes', () => {
  const withNotes = (personalNotes) => graphHolds({ ...FULL, personalNotes });

  test.each([
    ['205 characters', 'n'.repeat(205)],
    ['line breaks and indents', 'One\r\n\r\n  - two\n\tthree'],
    ['a code fence and a heading', 'a\n```\n**Email**: x\n### b\n````'],
    ['40,000 characters', 'n'.repeat(40000)],
  ])('get shows them exactly as stored: %s', async (_label, notes) => {
    withNotes(notes);
    const { text, _meta } = await get();
    expect(text).toContain(`\n${notes}\n`);
    expect(text).not.toMatch(/cut at|shortened/i);
    expect(_meta).toEqual({ contactId: 'c1' });
    // Nothing in the notes can end the block they are in
    const [, fence] = /\*\*Notes\*\*:\n(`{3,})\n/.exec(text);
    expect(notes).not.toContain(fence);
    expect(text).toContain(`\n${fence}\n`);
  });

  test('get stops at 40,000 characters, and says how many are left out', async () => {
    withNotes(`${'n'.repeat(40000)}TAIL`);
    const { text, _meta } = await get();
    expect(text).toContain('n'.repeat(40000));
    expect(text).not.toContain('TAIL');
    expect(text).toContain('Notes cut at 40,000 of 40,004 characters');
    expect(text).toMatch(/Outlook/);
    expect(text).toMatch(/`notes` replaces all of them/);
    expect(_meta).toEqual({ contactId: 'c1', notesCut: true });
  });

  test.each(SHORT)(
    '%s shows the start and names the way to the rest',
    async (_label, args) => {
      withNotes(`${'n'.repeat(1200)}TAIL`);
      const { text } = await run(args);
      expect(text).toContain(
        `**Notes**: ${'n'.repeat(200)}... (shortened; action=\`get\` shows all 1,204 characters)\n`
      );
      expect(text).not.toContain('n'.repeat(201));
    }
  );

  test.each(SHORT)(
    '%s: short notes on one line are whole',
    async (_label, args) => {
      withNotes('Met in Melbourne');
      expect((await run(args)).text).toContain('**Notes**: Met in Melbourne\n');
    }
  );

  test.each(SHORT)(
    '%s: line breaks taken out are not passed off as the notes',
    async (_label, args) => {
      withNotes('One\nTwo');
      expect((await run(args)).text).toContain(
        '**Notes**: One Two (spaces or line breaks left out; action=`get` shows all 7 characters)\n'
      );
    }
  );

  test.each(SHORT)('%s: notes longer than get shows', async (_label, args) => {
    withNotes('n'.repeat(52000));
    expect((await run(args)).text).toContain(
      '... (shortened; action=`get` shows the first 40,000 of 52,000 characters, and Outlook the rest)\n'
    );
  });

  test.each(SHORT)(
    '%s: spaces around the notes are not lost',
    async (_label, args) => {
      withNotes(' x\n');
      expect((await run(args)).text).toContain(
        '**Notes**: x (spaces or line breaks left out; action=`get` shows all 3 characters)\n'
      );
    }
  );

  test.each(SHORT)(
    '%s: notes of only spaces are not passed off as none',
    async (_label, args) => {
      withNotes('   ');
      expect((await run(args)).text).toContain(
        '**Notes**: only spaces or line breaks (3 characters)\n'
      );
    }
  );

  test('get shows notes of only spaces', async () => {
    withNotes('   ');
    expect((await get()).text).toContain('**Notes**:\n```\n   \n```\n');
  });

  test('a list of 100 long notes stays short', async () => {
    graphHolds(
      ...Array.from({ length: 100 }, (_, i) => ({
        id: `c${i}`,
        displayName: `Contact ${i}`,
        personalNotes: 'n'.repeat(30000),
      }))
    );
    const { text } = await run({
      action: 'list',
      count: 100,
      outputVerbosity: 'full',
    });
    expect(text.length).toBeLessThan(40000);
  });
});

describe('list and search', () => {
  const STANDARD = [
    ['list', { action: 'list' }],
    ['search', { action: 'search', query: 'Jane' }],
    [
      'search, matched locally',
      { action: 'search', query: '@example.invalid' },
    ],
  ];

  test.each(STANDARD)(
    'standard %s shows job title, company and every phone',
    async (_label, args) => {
      const { text } = await run(args);
      expect(text).toContain('**Job Title**: v-jobTitle');
      expect(text).toContain('**Company**: v-companyName');
      expect(text).toContain(
        '**Phone**: Mobile: v-mobilePhone | Work: v-work-1, v-work-2 | Home: v-home-1, v-home-2'
      );
      expect(text).not.toContain('v-personalNotes');
      expect(text).not.toContain('v-department');
    }
  );

  test.each(STANDARD)(
    'minimal %s shows name, addresses and ID only',
    async (_label, args) => {
      const { text } = await run({ ...args, outputVerbosity: 'minimal' });
      expect(text).toContain(
        '### Dr Jane Smith\n**Email**: jane@example.invalid, home@example.invalid\n*ID: `c1`*\n'
      );
      expect(text).not.toContain('v-');
    }
  );

  test.each(SHORT.slice(0, 3))(
    'full %s shows every field',
    async (_label, args) => {
      const { text } = await run(args);
      for (const value of strings(DISPLAYED)) expect(text).toContain(value);
    }
  );
});

describe('stored text stays on its own line', () => {
  const FORGED = 'x\n**Email**: other@example.invalid\u2028### y';
  const spoiled = (value) => {
    if (typeof value === 'string') return FORGED;
    if (Array.isArray(value)) return value.map(spoiled);
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, spoiled(item)])
    );
  };

  test.each([['get', { action: 'get', id: 'c1' }], ...SHORT])(
    '%s',
    async (_label, args) => {
      const contact = spoiled(FULL);
      graphHolds({ ...contact, id: 'c1', personalNotes: null });
      const { text } = await run(args);
      const lines = text.split(/[\n\u2028]/);
      expect(lines.filter((line) => line.startsWith('### '))).toHaveLength(1);
      expect(lines.filter((line) => line.startsWith('**Email**'))).toHaveLength(
        1
      );
    }
  );
});

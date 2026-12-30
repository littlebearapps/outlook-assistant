/**
 * A field Graph wasn't asked for, or didn't send, is never shown as a fact
 * (#526). A thread read printed `Attachments: No` and Graph's short preview as
 * the whole message, because it hadn't asked for those fields. The stub here
 * returns only what `$select` names, as Graph does.
 */
jest.mock('../../utils/graph-api');

const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const graph = require('../../utils/graph-api');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');

enableSharedMailbox();

/** The most a thread read may put in the chat. */
const THREAD_LIMIT = 80000;
const DELTA =
  "https://graph.microsoft.com/v1.0/me/mailFolders('f')/messages/delta?$deltatoken=next";

const dispatch = createRequestHandler(TOOLS);
const run = async (name, args) => {
  const result = await dispatch({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });
  expect(result.isError).toBeFalsy();
  return result.content[0].text;
};
const search = (args) => run('search-emails', args);

const person = (name) => ({
  emailAddress: { name, address: `${name.toLowerCase()}@example.com` },
});
const PREVIEW = 'Hello, here is the start';
const BODY = `${PREVIEW} ${'word '.repeat(80)}THE END`;

const message = (fields = {}) => ({
  id: 'AAMk1',
  conversationId: 'conv-1',
  internetMessageId: '<m1@example.com>',
  subject: 'Contract',
  receivedDateTime: '2026-12-01T00:00:00Z',
  from: person('Ann'),
  toRecipients: [person('Bob')],
  ccRecipients: [person('Cho')],
  bccRecipients: [],
  importance: 'high',
  hasAttachments: true,
  isRead: true,
  parentFolderId: 'inbox-id',
  changeKey: 'k',
  bodyPreview: PREVIEW,
  body: { contentType: 'text', content: BODY },
  internetMessageHeaders: [{ name: 'DKIM-Signature', value: 'v=1' }],
  ...fields,
});

/** Only the fields `$select` names, as Graph answers. */
const project = (row, select) => {
  const keep = String(select).split(',');
  return Object.fromEntries(
    Object.entries(row).filter(([key]) => keep.includes(key))
  );
};

/** Answer reads from `rows`; a delta token gets `changes` just as given. */
function mailbox(rows, changes = []) {
  graph.callGraphAPI.mockImplementation(
    (_token, _method, path, _body, params = {}) => {
      if (path === DELTA) {
        return Promise.resolve({ value: changes, '@odata.deltaLink': DELTA });
      }
      if (!/\/messages/.test(path)) return Promise.resolve({ id: 'inbox-id' });
      const found = rows.map((row) => project(row, params.$select));
      if (/\/messages\/(?!delta)/.test(path)) return Promise.resolve(found[0]);
      return Promise.resolve({
        value: found,
        ...(path.endsWith('delta') && { '@odata.deltaLink': DELTA }),
      });
    }
  );
  graph.callGraphAPIPaginated.mockImplementation(
    (_token, _method, _path, params = {}) =>
      Promise.resolve({
        value: rows.map((row) => project(row, params.$select)),
      })
  );
}

beforeEach(() => {
  jest.resetAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
});
afterEach(() => jest.restoreAllMocks());

describe('reading a thread', () => {
  const VERBOSITIES = ['minimal', 'standard', 'full'];

  test.each(VERBOSITIES)(
    '%s shows the real importance, attachments and CC',
    async (outputVerbosity) => {
      mailbox([message()]);
      const text = await search({ conversationId: 'conv-1', outputVerbosity });

      expect(text).toContain('**Importance:** high');
      expect(text).toContain('**Attachments:** Yes');
      expect(text).toMatch(/\*\*CC:\*\* .*cho@example\.com/);
    }
  );

  test.each(['standard', 'full'])(
    '%s shows the body, not the preview',
    async (outputVerbosity) => {
      mailbox([message()]);
      const text = await search({ conversationId: 'conv-1', outputVerbosity });

      expect(text).toContain('THE END');
      expect(text).not.toMatch(/preview/i);
    }
  );

  test('minimal shows the preview and says that is what it is', async () => {
    mailbox([message()]);
    const text = await search({
      conversationId: 'conv-1',
      outputVerbosity: 'minimal',
    });

    expect(text).toContain(PREVIEW);
    expect(text).not.toContain('THE END');
    expect(text).toMatch(/preview only/i);
  });

  test('full shows each message ID and Message-ID', async () => {
    mailbox([message()]);
    const text = await search({
      conversationId: 'conv-1',
      outputVerbosity: 'full',
    });

    expect(text).toContain('**ID:** `AAMk1`');
    expect(text).toContain('**Message-ID:** `<m1@example.com>`');
  });

  test('a long body at standard has the usual note', async () => {
    mailbox([
      message({ body: { contentType: 'text', content: 'y'.repeat(5000) } }),
    ]);
    const text = await search({ conversationId: 'conv-1' });

    expect(text).toContain('Body truncated at 2,000 of 5,000 characters.');
    expect(text).toMatch(/call read-email with id=`AAMk1`/);
  });
});

describe('a long thread', () => {
  const thread = (count, fields) =>
    Array.from({ length: count }, (_, i) =>
      message({
        id: `AAMk${i}-`.padEnd(150, 'x'),
        receivedDateTime: new Date(Date.UTC(2026, 10, 1, i)).toISOString(),
        ...fields(i),
      })
    );
  const bodyOf = (length) => (i) => ({
    body: { contentType: 'text', content: `start${i}. ${'y'.repeat(length)}` },
  });

  test('is shown whole while it fits', async () => {
    mailbox(thread(2, bodyOf(30000)));
    const text = await search({
      conversationId: 'conv-1',
      outputVerbosity: 'full',
    });

    expect(text.match(/y{30000}/g)).toHaveLength(2);
    expect(text).not.toMatch(/truncated|shortened|left out/i);
  });

  test.each([
    [10, 'full'],
    [100, 'standard'],
    [100, 'full'],
  ])('of %i messages stays within the limit at %s', async (count, level) => {
    mailbox(thread(count, bodyOf(39000)));
    const text = await search({
      conversationId: 'conv-1',
      outputVerbosity: level,
      sharedMailbox: 'team@example.com',
    });

    expect(text.length).toBeLessThanOrEqual(THREAD_LIMIT);
    // It uses what it may, and starts with what was cut and the way to the rest.
    expect(text.length).toBeGreaterThan(THREAD_LIMIT * 0.8);
    const start = text.slice(0, 1500);
    expect(start).toContain('80,000');
    expect(start).toMatch(/target=conversation/);
    expect(start).toMatch(/conversationId=`conv-1`/);
    expect(start).toMatch(/sharedMailbox=team@example\.com/);
    // The newest message is always there.
    expect(text).toContain(`start${count - 1}. y`);
  });

  test('of ten messages shows the start of every one', async () => {
    mailbox(thread(10, bodyOf(39000)));
    const text = await search({
      conversationId: 'conv-1',
      outputVerbosity: 'full',
    });

    for (let i = 0; i < 10; i++) expect(text).toContain(`start${i}. yyy`);
    // Only the cut ones say so.
    expect(text.match(/truncated at/g)).toHaveLength(10);
  });

  test('takes the space from the long messages, not the short ones', async () => {
    mailbox(thread(10, (i) => bodyOf(i < 5 ? 1000 : 39000)(i)));
    const text = await search({
      conversationId: 'conv-1',
      outputVerbosity: 'full',
    });

    expect(text.length).toBeLessThanOrEqual(THREAD_LIMIT);
    expect(text.match(/start\d\. y{1000}\n/g)).toHaveLength(5);
    expect(text.match(/truncated at/g)).toHaveLength(5);
  });

  // Here the shorter note under each body is all it takes to fit.
  test('counts the bodies cut at the usual 2,000 characters too', async () => {
    mailbox(thread(32, bodyOf(3000)));
    const text = await search({ conversationId: 'conv-1' });

    expect(text.length).toBeLessThanOrEqual(THREAD_LIMIT);
    expect(text).toContain('32 bodies are cut short');
    expect(text).toMatch(/target=conversation.* format=markdown/);
    expect(text.match(/truncated at 2,000 of/g)).toHaveLength(32);
  });

  const people = (count, name = 'User') =>
    Array.from({ length: count }, (_, i) => ({
      emailAddress: { name: `${name}${i}`, address: `${i}@example.com` },
    }));

  test('to hundreds of people keeps every message and shortens the lists', async () => {
    mailbox(
      thread(40, (i) => ({
        ...bodyOf(10)(i),
        toRecipients: people(200),
        // Short lists stay whole.
        ccRecipients: people(3, 'Copy'),
      }))
    );
    const text = await search({ conversationId: 'conv-1' });

    expect(text.length).toBeLessThanOrEqual(THREAD_LIMIT);
    for (let i = 0; i < 40; i++) expect(text).toContain(`start${i}. y`);
    expect(text).toContain('40 messages have shortened recipient lists');
    // Of the exports, JSON alone holds every recipient and header.
    expect(text).toMatch(/target=conversation.* format=json/);
    expect(text).not.toMatch(/left out/);
    expect(text).toMatch(
      /\*\*To:\*\* User0 <0@example\.com>, .*… and 1\d\d more/
    );
    expect(text).toContain('Copy2 <2@example.com>\n');
  });

  test('of one message to 500 people with long names stays within the limit', async () => {
    mailbox([
      message({
        toRecipients: people(500, 'N'.repeat(150)),
        ccRecipients: people(500, 'M'.repeat(150)),
      }),
    ]);
    const text = await search({
      conversationId: 'conv-1',
      outputVerbosity: 'full',
    });

    expect(text.length).toBeLessThanOrEqual(THREAD_LIMIT);
    expect(text).toContain('THE END');
    expect(text).toContain('1 message has shortened recipient lists');
    expect(text).toMatch(/… and 49\d more/);
  });

  test('with hundreds of header lines stays within the limit and says so', async () => {
    const internetMessageHeaders = Array.from({ length: 2000 }, (_, i) => ({
      name: 'Received',
      value: `from host${i} ${'z'.repeat(50)}`,
    }));
    mailbox([message({ internetMessageHeaders })]);
    const text = await search({
      conversationId: 'conv-1',
      includeHeaders: true,
    });

    expect(text.length).toBeLessThanOrEqual(THREAD_LIMIT);
    expect(text).toMatch(/\n… and 19\d\d more/);
    expect(text).toContain('1 message has shortened header lists');
    expect(text).toMatch(/target=conversation.* format=json/);
  });

  test('read-email still names everyone', async () => {
    mailbox([message({ toRecipients: people(500, 'N'.repeat(150)) })]);
    const text = await run('read-email', { id: 'AAMk1' });

    expect(text).toContain('<499@example.com>');
    expect(text).not.toMatch(/and \d+ more/);
  });

  test('leaves out the oldest messages when even short headers are too much', async () => {
    mailbox(
      thread(100, (i) => ({
        ...bodyOf(10)(i),
        toRecipients: people(200),
        ccRecipients: people(200),
      }))
    );
    const text = await search({ conversationId: 'conv-1' });

    expect(text.length).toBeLessThanOrEqual(THREAD_LIMIT);
    expect(text).toContain('**Messages**: 100');
    expect(text).toMatch(/the oldest \d+ messages are left out/);
    expect(text).toContain('start99. y');
    expect(text).not.toContain('start0. y');
  });

  // Cutting a short body adds a note longer than what it saves.
  test('leaves nobody out when whole short bodies would fit', async () => {
    mailbox(
      thread(100, (i) => ({
        toRecipients: people(10),
        body: { contentType: 'text', content: 'x'.repeat(i < 90 ? 255 : 3000) },
      }))
    );
    const text = await search({ conversationId: 'conv-1' });

    expect(text.length).toBeLessThanOrEqual(THREAD_LIMIT);
    expect(text).not.toMatch(/left out|shortened/);
    expect(text).toContain('so 10 bodies are cut short.');
    expect(text.match(/\nx{255}\n/g)).toHaveLength(90);
  });

  test('_meta counts every body that is cut, in a short thread too', async () => {
    const meta = async () => {
      const result = await dispatch({
        method: 'tools/call',
        params: {
          name: 'search-emails',
          arguments: { conversationId: 'conv-1' },
        },
        id: 1,
      });
      return result._meta;
    };
    mailbox(thread(2, (i) => bodyOf(i ? 5000 : 10)(i)));
    expect(await meta()).toMatchObject({ bodiesCut: 1, messagesLeftOut: 0 });
    mailbox(thread(100, bodyOf(3000)));
    expect(await meta()).toMatchObject({ bodiesCut: 100, messagesLeftOut: 0 });
  });

  test('is never cut inside a character', async () => {
    mailbox(
      thread(10, () => ({
        body: { contentType: 'text', content: '😀'.repeat(19000) },
      }))
    );
    const text = await search({
      conversationId: 'conv-1',
      outputVerbosity: 'full',
    });

    expect(text.length).toBeLessThanOrEqual(THREAD_LIMIT);
    expect(text).not.toMatch(/\ufffd|\p{Surrogate}/u);
  });
});

describe('delta sync', () => {
  const sync = (args) => search({ deltaMode: true, ...args });
  const changed = (item, outputVerbosity) => {
    mailbox([], [item]);
    return sync({ deltaToken: DELTA, outputVerbosity });
  };

  test('full shows the real recipients and importance', async () => {
    mailbox([message()]);
    const text = await sync({ outputVerbosity: 'full' });

    expect(text).toMatch(/\| To \| .*bob@example\.com/);
    expect(text).toMatch(/\| CC \| .*cho@example\.com/);
    expect(text).toContain('| Importance | high |');
    expect(text).toContain('| Attachments | Yes |');
  });

  // A token keeps the `$select` it was issued with: before v3.14.7 that had
  // no recipients or importance.
  test('full leaves out what an older token never asked for', async () => {
    const old = project(
      message(),
      'id,subject,from,receivedDateTime,isRead,hasAttachments,parentFolderId,changeKey'
    );
    const text = await changed(old, 'full');

    expect(text).toContain('### 1. Contract');
    expect(text).toContain('| Attachments | Yes |');
    expect(text).not.toMatch(/\| (To|CC|Importance) \|/);
    expect(text).not.toContain('Changed Items');
  });

  const row = project(
    message(),
    'id,subject,from,receivedDateTime,isRead,hasAttachments,toRecipients,ccRecipients,importance'
  );
  const without = (...fields) =>
    Object.fromEntries(
      Object.entries(row).filter(([key]) => !fields.includes(key))
    );

  describe.each(['standard', 'full'])('at %s', (outputVerbosity) => {
    test.each([
      ['subject'],
      ['receivedDateTime'],
      ['isRead'],
      ['hasAttachments'],
    ])('an item without %s is a changed item', async (field) => {
      const text = await changed(without(field), outputVerbosity);

      expect(text).toContain('### Changed Items (1)');
      expect(text).not.toContain('### Emails');
      expect(text).not.toMatch(/unknown|\(no subject\)|unread|📎/i);
    });

    test('the changed item in the issue', async () => {
      const text = await changed(
        { id: 's', subject: 'changed' },
        outputVerbosity
      );

      expect(text).toContain('- ID: `s` (changed: subject)');
      expect(text).not.toMatch(/unknown|unread|normal/i);
    });
  });

  test.each([
    ['no subject', without('subject')],
    ['a subject and little else', { id: 'AAMk1', subject: 'changed' }],
  ])('minimal: an item with %s names what changed', async (_name, item) => {
    const text = await changed(item, 'minimal');

    expect(text).toMatch(/1\. AAMk1 \| changed: /);
    expect(text).not.toMatch(/unknown|\(no s/i);
  });

  // Live (2026-12-28): Graph sends a draft whole, but with no `from` until it
  // has one, both when it is new and after a change to its subject.
  test.each([
    ['minimal', '1. AAMk1 | Contract | (no sender)'],
    ['standard', '1. **Contract** 📎\n   Date: '],
    ['full', '### 1. Contract\n\n| Field | Value |\n|-------|-------|\n| To |'],
  ])('a draft without a sender at %s', async (outputVerbosity, expected) => {
    const later = await changed(without('from'), outputVerbosity);
    mailbox([without('from')]);
    const first = await sync({ outputVerbosity });
    const listed = await search({ folder: 'drafts', outputVerbosity });

    for (const text of [later, first, listed]) {
      expect(text).toContain(expected);
      expect(text).not.toMatch(/unknown|changed:|Changed Items|From/);
    }
  });

  test('minimal: a missing date matters only where it is shown', async () => {
    const text = await changed(without('receivedDateTime'), 'minimal');
    expect(text).toContain('1. AAMk1 | Contract | ann@example.com');
  });

  test('null and empty values are values, not missing ones', async () => {
    const text = await changed(
      { ...row, subject: '', from: null, toRecipients: [] },
      'full'
    );

    expect(text).toContain('### 1. (no subject)');
    expect(text).toMatch(/\| From \| Unknown/);
    expect(text).not.toContain('Changed Items');
  });
});

describe('other callers of the same formatters', () => {
  test('read-email at minimal shows CC and labels the preview', async () => {
    mailbox([message()]);
    const text = await run('read-email', {
      id: 'AAMk1',
      outputVerbosity: 'minimal',
    });

    expect(text).toMatch(/\*\*CC:\*\* .*cho@example\.com/);
    expect(text).toContain(PREVIEW);
    expect(text).toMatch(/preview only/i);
  });

  test.each([
    ['a list', {}],
    ['a search', { from: 'ann@example.com' }],
    ['a Message-ID lookup', { internetMessageId: '<m1@example.com>' }],
  ])('%s at full shows CC', async (_name, args) => {
    mailbox([message()]);
    const text = await search({ ...args, outputVerbosity: 'full' });

    expect(text).toMatch(/\| CC \| .*cho@example\.com/);
    expect(text).toContain('| Importance | high |');
  });
});

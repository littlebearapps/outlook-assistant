/**
 * Caller-supplied IDs are interpolated into Graph resource paths. A `.`/`..`
 * segment survives encodeURIComponent and the URL parser then resolves it,
 * walking the request to a different resource (another mailbox, another API
 * version). These tests run the REAL graph-api module with `https` mocked and
 * assert that no request is ever issued for such paths — for reads, PATCH,
 * DELETE, raw MIME, $batch, and a relative deltaToken.
 */
const https = require('https');
const { EventEmitter } = require('events');
const config = require('../../config');

jest.mock('https');
jest.mock('../../auth');

const { ensureAuthenticated } = require('../../auth');
const {
  assertSafeResourcePath,
  callGraphAPI,
  callGraphAPIPaginated,
  callGraphAPIRaw,
  callGraphAPIBatch,
} = require('../../utils/graph-api');
const { idSegment } = require('../../utils/graph-path');
const { graphFailureError } = require('../../utils/graph-failure');
const handleReadEmail = require('../../email/read');
const handleMarkAsRead = require('../../email/mark-as-read');
const handleDraft = require('../../email/draft');
const handleListEmailsDelta = require('../../email/delta');
const { TOOLS } = require('../../tools');
const { handleGetMimeContent } = require('../../email/mime');

const handleManageRules = (args) =>
  TOOLS.find((tool) => tool.name === 'manage-rules').handler(args);

const originalTestMode = config.USE_TEST_MODE;

function mockOk(body = { value: [] }) {
  https.request.mockImplementation((_url, _opts, cb) => {
    const req = new EventEmitter();
    req.write = jest.fn();
    req.setTimeout = jest.fn();
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.setEncoding = jest.fn();
      process.nextTick(() => {
        cb(res);
        res.emit('data', JSON.stringify(body));
        res.emit('end');
      });
    };
    return req;
  });
}

function textOf(result) {
  return result.content.map((c) => c.text).join('\n');
}

const TRAVERSALS = [
  '../../users/victim@contoso.com/messages/AAA',
  'AAA/../../../beta/me',
  '%2e%2e/%2e%2e/users/victim@contoso.com/messages/AAA',
  '%2E%2E/x',
  '%252e%252e/x',
  './AAA',
  // A `?` or `#` in an ID is part of the path that is sent, not its end
  'AAA?/../../contacts',
  'AAA?x=y/../../contacts',
  'AAA#/../../contacts',
  'AAA%3F/../../contacts',
  'AAA%23/../../contacts',
  'AAA?/%2e%2e/.%2E/contacts',
  '..?',
  '..#',
  // Separators a later decoder would see
  'AAA%2F..%2F..%2Fcontacts',
  'AAA%252f..%252f..%252fcontacts',
  'AAA\\..\\..\\contacts',
  'AAA?\\..\\..\\contacts',
  'AAA%5C..%5C..%5Ccontacts',
  // Characters URL parsers strip
  'AAA/.\t./.\n./contacts',
  'AAA?/.\r./contacts',
  'AAA/.%09./contacts',
  'AAA/%0d../contacts',
  // Mixed and deep encodings, and a broken escape beside a good one
  'AAA/%25%32%65%2e/contacts',
  'AAA/..%2f%zz/contacts',
  `AAA/%${'25'.repeat(40)}2e./contacts`,
];

beforeEach(() => {
  jest.clearAllMocks();
  config.USE_TEST_MODE = false;
  ensureAuthenticated.mockResolvedValue('tok');
  jest.spyOn(console, 'error').mockImplementation(() => {});
  mockOk();
});

afterEach(() => {
  console.error.mockRestore();
});

afterAll(() => {
  config.USE_TEST_MODE = originalTestMode;
});

describe('assertSafeResourcePath', () => {
  test.each(TRAVERSALS)('rejects %s', (id) => {
    expect(() => assertSafeResourcePath(`me/messages/${id}`)).toThrow(
      /dot|"\."/
    );
  });

  test('accepts ordinary Graph ids, including dots inside a segment', () => {
    expect(() =>
      assertSafeResourcePath(
        'users/first.last@contoso.com/messages/AAMkAGI2..x=/attachments'
      )
    ).not.toThrow();
  });

  test('accepts a literal percent, `?` or `#` that hides nothing', () => {
    for (const id of ['50%', 'a%zz', 'a?b', 'a#b', 'a...b', '...']) {
      expect(() => assertSafeResourcePath(`me/messages/${id}`)).not.toThrow();
    }
  });
});

describe('callGraphAPI never issues a request for dot-segment paths', () => {
  describe.each(['GET', 'POST', 'PATCH', 'PUT', 'DELETE'])('%s', (method) => {
    test.each(TRAVERSALS)('%j is refused', async (id) => {
      await expect(
        callGraphAPI('tok', method, `me/messages/${id}`, { isRead: true })
      ).rejects.toThrow(/Invalid resource path/);
      expect(https.request).not.toHaveBeenCalled();
    });
  });

  test.each(TRAVERSALS)('paginated: %j is refused', async (id) => {
    await expect(
      callGraphAPIPaginated('tok', 'GET', `me/mailFolders/${id}/messages`)
    ).rejects.toThrow(/Invalid resource path/);
    expect(https.request).not.toHaveBeenCalled();
  });

  test.each([
    'me/messages/../../contacts',
    'me/messages/%2e%2e/contacts?$top=1',
    'me/messages/.\t./contacts',
    'me\\..\\users/x/messages',
    'me/messages/x%2F..%2F..%2Fcontacts',
    '..',
  ])('full continuation link: %j is refused', async (path) => {
    const link = `https://graph.microsoft.com/v1.0/${path}`;
    await expect(callGraphAPI('tok', 'GET', link)).rejects.toThrow(
      /Invalid resource path/
    );
    expect(https.request).not.toHaveBeenCalled();
  });

  test.each([
    "https://graph.microsoft.com/v1.0/me/mailFolders('AAMk..x%3D')/messages/delta?$skiptoken=a/../b",
    "https://graph.microsoft.com/v1.0/users/first.last@contoso.com/messages?$filter=subject%20eq%20'../..'",
    'https://graph.microsoft.com/v1.0/me/messages?$skip=10',
    "https://graph.microsoft.com/v1.0/me/mailFolders('AAMk%2Fx')/messages?$skip=10",
  ])('full continuation link: %s goes out unchanged', async (link) => {
    await callGraphAPI('tok', 'GET', link);
    expect(https.request.mock.calls[0][0]).toBe(link);
  });

  test('every printable character in an ID is sent as one segment', async () => {
    const printable = Array.from({ length: 95 }, (_, i) =>
      String.fromCharCode(32 + i)
    )
      .filter((c) => !'/\\'.includes(c))
      .join('');
    for (const id of [printable, 'é日本', "o'brien", 'a?b=c#d']) {
      https.request.mockClear();
      await callGraphAPI('tok', 'GET', `me/messages/${id}`, null, {
        $select: 'id',
      });
      const url = new URL(https.request.mock.calls[0][0]);
      expect(url.pathname).toBe(`/v1.0/me/messages/${encodeURIComponent(id)}`);
      expect(url.search).toBe('?%24select=id');
    }
  });

  test('normal paths still go out', async () => {
    await callGraphAPI('tok', 'GET', 'me/messages/AAMk=');
    expect(https.request).toHaveBeenCalledTimes(1);
    expect(https.request.mock.calls[0][0]).toBe(
      'https://graph.microsoft.com/v1.0/me/messages/AAMk%3D'
    );
  });
});

describe('an ID put into a path with idSegment', () => {
  const requestLine = () => {
    const url = https.request.mock.calls[0][0];
    return url.replace('https://graph.microsoft.com/v1.0/', '');
  };
  const printable = Array.from({ length: 95 }, (_, i) =>
    String.fromCharCode(32 + i)
  )
    .filter((c) => !'/\\'.includes(c))
    .join('');

  test.each(['%', '%25', '%41', 'a%zz', '2F', '%2', 'é日本', printable])(
    '%j is encoded exactly once',
    async (id) => {
      await callGraphAPI('tok', 'POST', `me/messages/${idSegment(id)}/move`);
      expect(requestLine()).toBe(`me/messages/${encodeURIComponent(id)}/move`);
    }
  );

  test.each(['AAMkAGI2_-THVS+AAA=', 'inbox', '0e1f-22', "o'brien", 'a.b..c'])(
    'the ordinary ID %j is left alone',
    async (id) => {
      expect(idSegment(id)).toBe(id);
      await callGraphAPI('tok', 'DELETE', `me/messages/${idSegment(id)}`);
      expect(requestLine()).toBe(`me/messages/${encodeURIComponent(id)}`);
    }
  );

  test.each(TRAVERSALS)('%j is still refused', async (id) => {
    await expect(
      callGraphAPI('tok', 'GET', `me/messages/${idSegment(id)}`)
    ).rejects.toThrow(/Invalid resource path/);
    expect(https.request).not.toHaveBeenCalled();
  });
});

describe('an ID with a slash or backslash is never sent', () => {
  const SLASHES = [
    'x/y',
    'x/attachments/y',
    '/x',
    'x/',
    'x//y',
    '/',
    'x\\y',
    'x%2Fy',
    'x%2fy',
    'x%5Cy',
    'x%252fy',
    'x%25252Fy',
    'x%%32Fy',
    'x%2%46y',
    'x%%35Cy',
  ];
  const METHODS = ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'];
  const refusal = /^Invalid resource path: .*slash or backslash/;

  test.each(SLASHES)('%j', async (id) => {
    const path = `me/messages/${idSegment(id)}`;
    for (const method of METHODS) {
      await expect(callGraphAPI('tok', method, path, {})).rejects.toThrow(
        refusal
      );
      const batched = await callGraphAPIBatch('tok', [
        { method, path },
        { method, path: `${path}/attachments` },
      ]);
      for (const { error } of batched) expect(error.message).toMatch(refusal);
    }
    await expect(
      callGraphAPIPaginated('tok', 'GET', `${path}/attachments`)
    ).rejects.toThrow(refusal);
    await expect(callGraphAPIRaw('tok', id)).rejects.toThrow(refusal);
    expect(https.request).not.toHaveBeenCalled();
  });

  test('the refusal says what to do, whatever step the tool has', async () => {
    const error = await callGraphAPI(
      'tok',
      'GET',
      `me/messages/${idSegment('x/y')}`
    ).catch((e) => e);
    const result = graphFailureError(error, 'Failed to read', {
      byStatus: { 400: 'GENERIC' },
      nextStep: 'GENERIC',
    });
    expect(textOf(result)).toMatch(
      /Failed to read: Invalid resource path: .*\n+Next step: .*in Outlook/s
    );
    expect(textOf(result)).not.toContain('GENERIC');
  });
});

describe('an inbox rule whose listed ID has a slash', () => {
  const requests = () =>
    https.request.mock.calls.map(([url, { method }]) => {
      return `${method} ${new URL(url).pathname}`;
    });

  test.each([
    ['delete', { ruleId: 'AQAA/x=' }],
    ['delete', { ruleName: 'Filing' }],
    ['update', { ruleName: 'Filing', isEnabled: false }],
    ['reorder', { ruleName: 'Filing', sequence: 2 }],
  ])('%s %j is refused with a way forward', async (action, args) => {
    mockOk({
      value: [{ id: 'AQAA/x=', displayName: 'Filing', sequence: 1 }],
    });
    const result = await handleManageRules({ action, ...args });
    expect(requests()).toEqual(['GET /v1.0/me/mailFolders/inbox/messageRules']);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/slash or backslash.*make the change in O/s);
  });
});

describe('callGraphAPIRaw / callGraphAPIBatch', () => {
  test.each(['..', '.', ...TRAVERSALS])(
    'raw MIME refuses the id %j',
    async (id) => {
      await expect(callGraphAPIRaw('tok', id)).rejects.toThrow(
        /Invalid resource path/
      );
      expect(https.request).not.toHaveBeenCalled();
    }
  );

  test('raw MIME encodes the id and the mailbox once', async () => {
    await callGraphAPIRaw('tok', 'AA%B?c', 'users/a@x.com');
    expect(https.request.mock.calls[0][0]).toBe(
      'https://graph.microsoft.com/v1.0/users/a%40x.com/messages/AA%25B%3Fc/$value'
    );
  });

  test('raw MIME refuses a dot segment in the mailbox prefix', async () => {
    await expect(callGraphAPIRaw('tok', 'AAA', 'me/..')).rejects.toThrow(
      /Invalid resource path/
    );
    expect(https.request).not.toHaveBeenCalled();
  });

  /** The sub-requests of every `$batch` sent. */
  function watchBatches() {
    const requests = [];
    mockOk({ responses: [] });
    const send = https.request.getMockImplementation();
    https.request.mockImplementation((...args) => {
      const req = send(...args);
      req.write = (chunk) => requests.push(...JSON.parse(chunk).requests);
      return req;
    });
    return requests;
  }

  test.each(['..', '.', ...TRAVERSALS])(
    '$batch refuses a sub-request with %j, and only that one',
    async (id) => {
      const requests = watchBatches();
      const [refused, ...sent] = await callGraphAPIBatch('tok', [
        { method: 'DELETE', path: `me/messages/${id}` },
        { method: 'GET', path: 'me/messages/AAA' },
        { method: 'GET', path: 'me/messages/BBB' },
      ]);
      expect(refused.error.message).toMatch(/Invalid resource path/);
      expect(requests.map((r) => r.url)).toEqual([
        '/me/messages/AAA',
        '/me/messages/BBB',
      ]);
      for (const { error } of sent) {
        expect(error.message).not.toMatch(/Invalid resource path/);
      }
    }
  );

  test('$batch sends the URL the same request alone would have', async () => {
    const paths = [
      'me/messages/AAMk=',
      'me/messages/A+B%',
      'me/messages/A#B',
      'me/messages/A B',
      'me/messages/A?B',
      'users/a@x.com/messages/AAA/move',
    ];
    const queryParams = { $select: 'categories' };
    for (const path of paths) {
      await callGraphAPI('tok', 'GET', path, null, queryParams);
    }
    const alone = https.request.mock.calls.map(([url]) =>
      url.replace('https://graph.microsoft.com/v1.0', '')
    );
    const requests = watchBatches();
    await callGraphAPIBatch(
      'tok',
      paths.map((path) => ({ method: 'GET', path, queryParams }))
    );
    expect(requests.map((r) => r.url)).toEqual(alone);
    expect(alone[1]).toMatch(/^\/me\/messages\/A%2BB%25\?/);
  });
});

describe('tool handlers surface the refusal instead of reaching another resource', () => {
  test('read-email (GET)', async () => {
    const result = await handleReadEmail({ id: TRAVERSALS[0] });
    expect(https.request).not.toHaveBeenCalled();
    expect(textOf(result)).toMatch(/Invalid resource path/);
  });

  test('update-email mark-read (PATCH)', async () => {
    const result = await handleMarkAsRead({ id: TRAVERSALS[0], isRead: true });
    expect(https.request).not.toHaveBeenCalled();
    expect(textOf(result)).toMatch(/Invalid resource path/);
  });

  test('draft delete (DELETE)', async () => {
    const result = await handleDraft({ action: 'delete', id: TRAVERSALS[0] });
    expect(https.request).not.toHaveBeenCalled();
    expect(textOf(result)).toMatch(/Invalid resource path/);
  });

  test('export target=mime (raw)', async () => {
    const result = await handleGetMimeContent({ id: '..' });
    expect(https.request).not.toHaveBeenCalled();
    expect(textOf(result)).toMatch(/Invalid resource path/);
  });

  test('a relative deltaToken cannot dot-walk past the mailbox binding (F7)', async () => {
    const result = await handleListEmailsDelta({
      deltaToken:
        'me/../users/victim@contoso.com/mailFolders/inbox/messages/delta',
    });
    expect(https.request).not.toHaveBeenCalled();
    expect(textOf(result)).toMatch(/not a messages delta link/);
  });
});

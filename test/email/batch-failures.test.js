/**
 * Per-item writes whose items failed (#420, fourth live pass N2):
 * `update-email` flag/unflag/complete, `apply-category`, `folders` move and
 * batch `export` reported a failure of every item as success (no isError,
 * no next step, no wait for a long 429). Every item failed → a tool error
 * with the failure's next step; some failed → the result, its per-item
 * lines (status and code only) and one next step.
 */
jest.mock('../../utils/graph-api');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { callGraphAPI, callGraphAPIBatch } = require('../../utils/graph-api');
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');

const { batchThrough } = require('../helpers/graph-batch');

const call = createRequestHandler(TOOLS);
const BODY = 'secret body text';

const graphError = (status, code, retryAfter) =>
  Object.assign(
    new Error(
      `API call failed with status ${status}: {"error":{"code":"${code}","message":"${BODY}"}}`
    ),
    { status, graphCode: code, ...(retryAfter && { retryAfter }) }
  );

const FAILURES = [
  [
    '500',
    () => graphError(500, 'InternalServerError'),
    /This is often temporary/,
  ],
  [
    '429 with Retry-After 120',
    () => graphError(429, 'TooManyRequests', 120),
    /Microsoft Graph is throttling this account and asked to wait 120 seconds/,
  ],
];

let outputDir;
/** Message IDs whose requests fail, and how. */
let failing = { ids: new Set(), make: null };

const MESSAGE = (id) => ({
  id,
  flag: { flagStatus: 'flagged' },
  subject: `Subject ${id}`,
  receivedDateTime: '2026-01-01T09:00:00Z',
  from: { emailAddress: { address: 'a@example.com', name: 'A' } },
  toRecipients: [],
  body: { contentType: 'text', content: 'hello' },
  categories: [],
  hasAttachments: false,
});

const { mockSinglePage } = require('../helpers/graph-pages');

beforeEach(() => {
  mockSinglePage();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-batch-fail-'));
  callGraphAPI.mockImplementation((_t, _m, endpoint) => {
    const id = /messages\/([^/]+)/.exec(endpoint)?.[1];
    if (id && failing.ids.has(id)) return Promise.reject(failing.make());
    if (/mailFolders/.test(endpoint)) {
      return Promise.resolve({ id: 'F1', displayName: 'Archive', value: [] });
    }
    if (/masterCategories/.test(endpoint)) {
      return Promise.resolve({ value: [] });
    }
    return Promise.resolve(MESSAGE(id || 'x'));
  });
  callGraphAPIBatch.mockImplementation(batchThrough(callGraphAPI));
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(outputDir, { recursive: true, force: true });
});

const run = (name, args) =>
  call({ method: 'tools/call', params: { name, arguments: args }, id: 1 });

/** Each tool, with one and with two messages. */
const TOOL_CASES = [
  ['update-email flag', 'update-email', (ids) => ({ action: 'flag', ids })],
  ['update-email unflag', 'update-email', (ids) => ({ action: 'unflag', ids })],
  [
    'update-email complete',
    'update-email',
    (ids) => ({ action: 'complete', ids }),
  ],
  [
    'apply-category add',
    'apply-category',
    (ids) => ({ messageIds: ids, categories: ['Red category'], action: 'add' }),
  ],
  [
    'apply-category set',
    'apply-category',
    (ids) => ({ messageIds: ids, categories: ['Red category'] }),
  ],
  [
    'folders move',
    'folders',
    (ids) => ({
      action: 'move',
      emailIds: ids.join(','),
      targetFolderId: 'F1',
    }),
  ],
  [
    'export messages (json)',
    'export',
    (ids) => ({ target: 'messages', emailIds: ids, format: 'json', outputDir }),
  ],
  [
    'export messages (csv)',
    'export',
    (ids) => ({ target: 'messages', emailIds: ids, format: 'csv', outputDir }),
  ],
];

// A move answered with a 500 may have happened, under a new ID (#245).
const MOVE_UNCERTAIN = /An email whose move got no clear answer may have been/;
const stepFor = (label, failure, step) =>
  label === 'folders move' && failure === '500' ? MOVE_UNCERTAIN : step;

const cases = [];
for (const [label, tool, args] of TOOL_CASES) {
  for (const [failure, make, step] of FAILURES) {
    cases.push([
      label,
      failure,
      tool,
      args,
      make,
      stepFor(label, failure, step),
    ]);
  }
}

const countOf = (text, needle) => text.split(needle).length - 1;

describe.each(cases)('%s, %s', (_label, _failure, tool, args, make, step) => {
  test('every message failed: an error with the next step', async () => {
    failing = { ids: new Set(['AAMkBAD1', 'AAMkBAD2']), make };
    for (const ids of [['AAMkBAD1'], ['AAMkBAD1', 'AAMkBAD2']]) {
      const result = await run(tool, args(ids));
      const text = result.content[0].text;

      expect(result.isError).toBe(true);
      expect(text).toMatch(/^Couldn't /);
      expect(countOf(text, 'Next step:')).toBe(1);
      expect(text).toMatch(new RegExp(`Next step: ${step.source}`));
      expect(text).toMatch(/: (500 InternalServerError|429 TooManyRequests)/);
      expect(JSON.stringify(result)).not.toContain(BODY);
    }
  });

  test('some messages failed: the result, then one next step', async () => {
    failing = { ids: new Set(['AAMkBAD1']), make };
    const result = await run(tool, args(['AAMkGOOD', 'AAMkBAD1']));
    const text = result.content[0].text;

    expect(result.isError).toBeUndefined();
    expect(text).toMatch(/(500 InternalServerError|429 TooManyRequests)/);
    expect(countOf(text, 'Next step:')).toBe(1);
    expect(text).toMatch(new RegExp(`Next step: ${step.source}`));
    expect(JSON.stringify(result)).not.toContain(BODY);
  });
});

test('a long 429 on a single flag says how long to wait, not "a minute"', async () => {
  failing = {
    ids: new Set(['AAMkBAD1']),
    make: () => graphError(429, 'TooManyRequests', 120),
  };
  const result = await run('update-email', { action: 'flag', id: 'AAMkBAD1' });
  const text = result.content[0].text;

  expect(result.isError).toBe(true);
  expect(text).toBe(
    "Couldn't flag the message.\n- Message 1 (ID `AAMkBAD1`): 429 TooManyRequests\n\nNext step: Microsoft Graph is throttling this account and asked to wait 120 seconds (about 2 minutes): wait at least that long, then retry. Retrying sooner is refused the same way."
  );
});

test('several long 429s share one step with the longest wait', async () => {
  let n = 0;
  failing = {
    ids: new Set(['AAMkBAD1', 'AAMkBAD2']),
    make: () => graphError(429, 'TooManyRequests', ++n === 1 ? 90 : 300),
  };
  const result = await run('update-email', {
    action: 'flag',
    ids: ['AAMkBAD1', 'AAMkBAD2'],
  });
  const text = result.content[0].text;

  expect(countOf(text, 'Next step:')).toBe(1);
  expect(text).toContain('asked to wait 300 seconds');
  expect(text).not.toContain('asked to wait 90 seconds');
});

test('a batch export where every message failed writes no CSV file', async () => {
  failing = {
    ids: new Set(['AAMkBAD1']),
    make: () => graphError(500, 'InternalServerError'),
  };
  const result = await run('export', {
    target: 'messages',
    emailIds: ['AAMkBAD1'],
    format: 'csv',
    outputDir,
  });

  expect(result.isError).toBe(true);
  expect(result._meta).toMatchObject({ successful: 0, failed: 1 });
  expect(fs.readdirSync(outputDir)).toEqual([]);
});

// Coordinator follow-up to N2/N3: per-item and attachment failures that
// bypassed the long-429 step (#419).
describe('attachment and branch failures give the throttling wait (#419)', () => {
  const LONG = () => graphError(429, 'TooManyRequests', 120);
  const WAIT =
    'Next step: Microsoft Graph is throttling this account and asked to wait 120 seconds (about 2 minutes): wait at least that long, then retry.';

  /** Messages answer with an attachment; the attachment list fails. */
  const failAttachments = (make) =>
    callGraphAPI.mockImplementation((_t, _m, endpoint) => {
      if (endpoint.endsWith('/attachments')) return Promise.reject(make());
      const id = /messages\/([^/]+)/.exec(endpoint)?.[1] || 'x';
      return Promise.resolve({ ...MESSAGE(id), hasAttachments: true });
    });

  test('batch export: a long 429 on the attachment list says how long to wait', async () => {
    failAttachments(LONG);
    const result = await run('export', {
      target: 'messages',
      emailIds: ['AAMk1', 'AAMk2'],
      format: 'json',
      outputDir,
      includeAttachments: true,
    });
    const text = result.content[0].text;

    expect(result.isError).toBeUndefined();
    expect(result._meta.successful).toBe(2);
    expect(text).toContain('429 TooManyRequests');
    expect(countOf(text, 'Next step:')).toBe(1);
    expect(text).toContain(WAIT);
    expect(JSON.stringify(result)).not.toContain(BODY);
  });

  test('single export: a long 429 on the attachment list says how long to wait', async () => {
    failAttachments(LONG);
    const result = await run('export', {
      id: 'AAMk1',
      format: 'json',
      savePath: `${outputDir}/`,
    });
    const text = result.content[0].text;

    expect(result.isError).toBeUndefined();
    expect(text).toContain('429 TooManyRequests');
    expect(text).toContain(WAIT);
  });

  // Review: every failure carries its status's step (#408/#420), not only
  // our own refusals and long 429s.
  const STATUS_STEPS = [
    [
      '500',
      () => graphError(500, 'InternalServerError'),
      'Next step: This is often temporary',
    ],
    [
      '503',
      () => graphError(503, 'ServiceUnavailable'),
      'Next step: This is often temporary',
    ],
    [
      '403',
      () => graphError(403, 'ErrorAccessDenied'),
      'A 403 is a permission or policy decision',
    ],
    [
      '401',
      () => Object.assign(new Error('UNAUTHORIZED'), { status: 401 }),
      'Next step: Sign in with the `auth` tool',
    ],
  ];

  test.each(STATUS_STEPS)(
    'batch and single export: a %s on the attachment list has its next step',
    async (_n, make, step) => {
      failAttachments(make);
      const batch = await run('export', {
        target: 'messages',
        emailIds: ['AAMk1'],
        format: 'json',
        outputDir,
        includeAttachments: true,
      });
      const single = await run('export', {
        id: 'AAMk2',
        format: 'json',
        savePath: `${outputDir}/`,
      });

      for (const result of [batch, single]) {
        const text = result.content[0].text;
        expect(result.isError).toBeUndefined();
        expect(countOf(text, 'Next step:')).toBe(1);
        expect(text).toContain(step);
        expect(JSON.stringify(result)).not.toContain(BODY);
      }
    }
  );

  test.each(STATUS_STEPS)(
    'folders list: a %s on a branch has its next step',
    async (_n, make, step) => {
      callGraphAPI.mockImplementation((_t, _m, endpoint) => {
        if (endpoint.endsWith('/childFolders')) return Promise.reject(make());
        return Promise.resolve({
          value: [{ id: 'F1', displayName: 'Inbox', childFolderCount: 2 }],
        });
      });
      const result = await run('folders', { action: 'list' });
      const text = result.content[0].text;

      expect(result.isError).toBeUndefined();
      expect(text).toContain('Partial listing');
      expect(countOf(text, 'Next step:')).toBe(1);
      expect(text).toContain(step);
    }
  );

  test('folders list: a long 429 on a branch says how long to wait', async () => {
    callGraphAPI.mockImplementation((_t, _m, endpoint) => {
      if (endpoint.endsWith('/childFolders')) return Promise.reject(LONG());
      return Promise.resolve({
        value: [{ id: 'F1', displayName: 'Inbox', childFolderCount: 2 }],
      });
    });
    const result = await run('folders', { action: 'list' });
    const text = result.content[0].text;

    expect(result.isError).toBeUndefined();
    expect(text).toContain('Partial listing');
    expect(text).toContain('429 TooManyRequests');
    expect(countOf(text, 'Next step:')).toBe(1);
    expect(text).toContain(WAIT);
  });
});

// Review: an export where every message failed says no file was written,
// and, past the 100-message cap, which IDs were never tried.
describe('a batch export where every message failed (review)', () => {
  test.each(['json', 'csv'])(
    '%s: over 100 IDs, every one failing, names the cap and writes nothing',
    async (format) => {
      const ids = Array.from({ length: 150 }, (_, n) => `AAMkBAD${n}`);
      failing = {
        ids: new Set(ids),
        // Not an outage, which would end the export early (#264).
        make: () => graphError(404, 'ErrorItemNotFound'),
      };
      const result = await run('export', {
        target: 'messages',
        emailIds: ids,
        format,
        outputDir,
      });
      const text = result.content[0].text;

      expect(result.isError).toBe(true);
      expect(text).toMatch(
        /^Couldn't export any of the 100 messages; no file was written\./
      );
      expect(text).toContain(
        'Only the first 100 of 150 requested messages were tried (limit 100 per call); the remaining 50 IDs need another call.'
      );
      expect(countOf(text, 'Next step:')).toBe(1);
      expect(fs.readdirSync(outputDir)).toEqual([]);
    }
  );

  test('one message: says no file was written', async () => {
    failing = {
      ids: new Set(['AAMkBAD1']),
      make: () => graphError(500, 'InternalServerError'),
    };
    const result = await run('export', {
      target: 'messages',
      emailIds: ['AAMkBAD1'],
      format: 'json',
      outputDir,
    });

    expect(result.content[0].text).toMatch(
      /^Couldn't export the message; no file was written\.\n- ID `AAMkBAD1`: 500 InternalServerError/
    );
    expect(result.content[0].text).not.toContain('Only the first 100');
  });
});

// Fifth live pass P9: a batch whose items failed in different ways joined
// their steps in one paragraph. Each step now has its own line.
describe('different steps, one line each (P9)', () => {
  test.each(TOOL_CASES)(
    '%s: a 403 and a 500 beside a success',
    async (label, tool, args) => {
      callGraphAPI.mockImplementation((_t, _m, endpoint) => {
        const id = /messages\/([^/]+)/.exec(endpoint)?.[1];
        if (id === 'AAMkBAD1') {
          return Promise.reject(graphError(403, 'ErrorAccessDenied'));
        }
        if (id === 'AAMkBAD2') {
          return Promise.reject(graphError(500, 'InternalServerError'));
        }
        if (/mailFolders/.test(endpoint)) {
          return Promise.resolve({ id: 'F1', displayName: 'Archive' });
        }
        if (/masterCategories/.test(endpoint)) {
          return Promise.resolve({ value: [] });
        }
        return Promise.resolve(MESSAGE(id || 'x'));
      });
      const result = await run(
        tool,
        args(['AAMkGOOD', 'AAMkBAD1', 'AAMkBAD2'])
      );
      const text = result.content[0].text;

      expect(result.isError).toBeUndefined();
      const second = stepFor(label, '500', /This is often temporary/);
      expect(text).toMatch(
        new RegExp(
          `\nNext steps:\n- Run \`auth\` with action=about[^\n]*\n- ${second.source}[^\n]*`
        )
      );
      expect(text).not.toContain('Next step:');
    }
  );
});
// Fifth live pass P3: attachments throttled for different times gave two
// waits in one step.
test('batch export: attachments throttled for different times give one step, the longest wait (P3)', async () => {
  let n = 0;
  callGraphAPI.mockImplementation((_t, _m, endpoint) => {
    if (endpoint.endsWith('/attachments')) {
      return Promise.reject(
        graphError(429, 'TooManyRequests', ++n === 1 ? 120 : 3600)
      );
    }
    const id = /messages\/([^/]+)/.exec(endpoint)?.[1] || 'x';
    return Promise.resolve({ ...MESSAGE(id), hasAttachments: true });
  });
  const result = await run('export', {
    target: 'messages',
    emailIds: ['AAMk1', 'AAMk2'],
    format: 'json',
    outputDir,
    includeAttachments: true,
  });
  const text = result.content[0].text;

  expect(result.isError).toBeUndefined();
  expect(countOf(text, 'Next step:')).toBe(1);
  expect(text).toContain(
    'Next step: Microsoft Graph is throttling this account and asked to wait 3600 seconds (about an hour)'
  );
  expect(text).not.toContain('asked to wait 120 seconds');
});

test('batch export: a failed message and a throttled attachment share the longest wait (P3)', async () => {
  callGraphAPI.mockImplementation((_t, _m, endpoint) => {
    if (endpoint.endsWith('/attachments')) {
      return Promise.reject(graphError(429, 'TooManyRequests', 3600));
    }
    const id = /messages\/([^/]+)/.exec(endpoint)?.[1] || 'x';
    if (id === 'AAMkBAD1') {
      return Promise.reject(graphError(429, 'TooManyRequests', 120));
    }
    return Promise.resolve({ ...MESSAGE(id), hasAttachments: true });
  });
  const result = await run('export', {
    target: 'messages',
    emailIds: ['AAMk1', 'AAMkBAD1'],
    format: 'json',
    outputDir,
    includeAttachments: true,
  });
  const text = result.content[0].text;

  expect(countOf(text, 'Next step:')).toBe(1);
  expect(text).toContain('asked to wait 3600 seconds');
  expect(text).not.toContain('asked to wait 120 seconds');
});

// Fifth live pass P7: an export by searchQuery where every message failed
// dropped the note that the search stopped at its limit.
test.each(['json', 'csv'])(
  '%s: a search export where every message failed keeps the search-limit note (P7)',
  async (format) => {
    callGraphAPI.mockImplementation((_t, _m, endpoint, _b, params) => {
      if (
        /\/messages$/.test(endpoint) &&
        params?.$select === 'id,receivedDateTime'
      ) {
        return Promise.resolve({
          hasMore: true,
          value: Array.from({ length: 25 }, (_, n) => ({ id: `AAMkS${n}` })),
        });
      }
      if (/messages\/AAMkS/.test(endpoint)) {
        return Promise.reject(graphError(500, 'InternalServerError'));
      }
      return Promise.resolve({ value: [] });
    });
    const result = await run('export', {
      target: 'messages',
      searchQuery: { from: 'uber.com' },
      format,
      outputDir,
    });
    const text = result.content[0].text;

    expect(result.isError).toBe(true);
    expect(text).toMatch(
      /^Couldn't export any of the 25 messages; no file was written\./
    );
    expect(text).toContain(
      'The search stopped at 25 messages, the `searchQuery.maxResults` limit'
    );
    expect(text).not.toContain('\n>');
    expect(countOf(text, 'Next step:')).toBe(1);
  }
);

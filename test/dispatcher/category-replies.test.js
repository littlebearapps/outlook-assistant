/**
 * What `manage-category` update and `manage-focused-inbox` say they did, and
 * which override they touch (#583), through the dispatcher and the real Graph
 * client.
 */
const mockSignIn = jest.fn();
jest.mock('../../auth', () => ({
  ...jest.requireActual('../../auth'),
  ensureAuthenticated: mockSignIn,
}));

const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { startGraphStub, json } = require('../helpers/graph-stub');

let graph;
let answer;

beforeEach(async () => {
  mockSignIn.mockReset().mockResolvedValue('test-token');
  jest.spyOn(console, 'error').mockImplementation();
  graph = await startGraphStub((req, res) => answer(req, res));
});

afterEach(async () => {
  await graph.stop();
  console.error.mockRestore();
});

async function run(name, args) {
  const result = await createRequestHandler(TOOLS)({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });
  return { ...result, text: result.content[0].text };
}

const writes = () => graph.requests.filter((r) => r.method !== 'GET');

describe('manage-category update', () => {
  /** What Graph holds after the PATCH, whatever was asked for. */
  let stored;
  const update = (args) =>
    run('manage-category', { action: 'update', id: 'cat-1', ...args });

  beforeEach(() => {
    stored = { id: 'cat-1', displayName: 'Team', color: 'preset0' };
    answer = (req, res) => json(res, stored);
  });

  test.each([
    ['name', { displayName: 'X' }],
    ['colour', { color: 'preset7' }],
    ['name and colour', { displayName: 'X', color: 'preset7' }],
  ])('no requested %s stored: an error with a next step', async (_, args) => {
    const result = await update(args);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^Category update was not applied\./);
    expect(result.text).toContain('**Name**: Team');
    expect(result.text.match(/^- Requested/gm)).toHaveLength(
      Object.keys(args).length
    );
    expect(result.text).toMatch(/\n\nNext step: /);
    expect(result._meta.category).toMatchObject({
      displayName: 'Team',
      color: 'preset0',
    });
  });

  test.each([
    ['name', 'color', { displayName: 'X', color: 'preset0' }],
    ['colour', 'name', { displayName: 'Team', color: 'preset7' }],
  ])(
    'only the %s stored: a success that names the other',
    async (_, missed, now) => {
      stored = { id: 'cat-1', ...now };
      const result = await update({ displayName: 'X', color: 'preset7' });
      expect(result.isError).toBeUndefined();
      expect(result.text).toMatch(/^Category updated!/);
      expect(result.text.match(/^- Requested (\w+)/gm)).toEqual([
        `- Requested ${missed}`,
      ]);
    }
  );

  test('a name stored without its outer spaces was applied', async () => {
    const result = await update({ displayName: ' Team ' });
    expect(result.isError).toBeUndefined();
    expect(result.text).toMatch(/^Category updated!/);
    expect(result.text).not.toContain('Warning');
  });

  test.each([
    ['name', { id: 'cat-1', color: 'preset7' }, { color: 'preset7' }],
    ['colour', { id: 'cat-1', displayName: 'X' }, { displayName: 'X' }],
  ])('a %s left out of the read-back is not shown', async (_, reply, args) => {
    stored = reply;
    const { text } = await update(args);
    expect(text).toMatch(/^Category updated!/);
    expect(text).not.toContain('undefined');
    expect(text.match(/^\*\*(Name|Color|ID)\*\*/gm)).toHaveLength(2);
  });

  test.each([
    ['applied', { displayName: 'Team' }],
    ['not applied', { displayName: 'X' }],
  ])('action=set says it is deprecated when %s', async (_, args) => {
    const { text } = await update({ action: 'set', ...args });
    expect(text).toMatch(/action=`set` is a deprecated alias for `update`/);
  });

  test('a name stored with spaces that were not asked for was not applied', async () => {
    stored.displayName = ' Team ';
    const result = await update({ displayName: 'Team' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^Category update was not applied\./);
  });

  test.each([
    ['empty', {}],
    ['null', null],
    ['without the name', { id: 'cat-1', color: 'preset7' }],
    ['without the colour', { id: 'cat-1', displayName: 'X' }],
  ])('a read-back that is %s confirms nothing', async (_, reply) => {
    stored = reply;
    const result = await update({ displayName: 'X', color: 'preset7' });
    expect(result.isError).toBeUndefined();
    expect(result.text).toMatch(/^Category update was accepted, but /);
    expect(result.text).not.toMatch(/undefined|null/);
    expect(result._meta).toEqual({ categoryId: 'cat-1', confirmed: false });
  });

  test.each([
    ['500', (res) => json(res, { error: { code: 'Boom' } }, 500), '500 Boom'],
    [
      '403',
      (res) => json(res, { error: { code: 'ErrorAccessDenied' } }, 403),
      '403 ErrorAccessDenied',
    ],
    ['dropped connection', (res) => res.destroy(), ''],
  ])(
    'a read-back that fails (%s) is a success that says so',
    async (_, fail, label) => {
      answer = (req, res) =>
        req.method === 'GET' ? fail(res) : json(res, stored);
      const result = await update({ displayName: 'X' });
      expect(result.isError).toBeUndefined();
      expect(result.text).toMatch(/^Category update was accepted, but /);
      expect(result.text).toContain('**ID**: cat-1');
      expect(result.text).toContain(label);
      expect(result.text).toMatch(/Next step: .*manage-category.*action=list/);
      expect(result.text).not.toContain('action=get');
      expect(result._meta).toEqual({ categoryId: 'cat-1', confirmed: false });
      expect(writes()).toHaveLength(1);
    }
  );

  test('an update Graph refuses is still an error', async () => {
    answer = (req, res) =>
      json(res, { error: { code: 'ErrorItemNotFound' } }, 404);
    const result = await update({ displayName: 'X' });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^Error updating category \(404 /);
  });
});

describe('manage-focused-inbox', () => {
  const CLEAN = 'news@example.com';
  let overrides;
  /** Whether Graph leaves the sender out of its reply to a write. */
  let nameless;

  const save = (...addresses) => {
    overrides = addresses.map((address, i) => ({
      id: `o${i + 1}`,
      classifyAs: 'other',
      senderEmailAddress: { name: 'News', address },
    }));
  };
  const call = (action, emailAddress, more) =>
    run('manage-focused-inbox', { action, emailAddress, ...more });
  /** Each write as its method and the override it names, e.g. `PATCH o1`. */
  const done = () =>
    writes().map((r) => `${r.method} ${r.path.split('/')[3] || 'new'}`);

  beforeEach(() => {
    nameless = false;
    overrides = [];
    answer = (req, res) => {
      if (req.method === 'GET') return json(res, { value: overrides });
      if (req.method === 'DELETE') {
        res.writeHead(204);
        return res.end();
      }
      const { classifyAs, senderEmailAddress } = JSON.parse(req.body);
      return json(res, {
        id: 'saved',
        classifyAs,
        ...(!nameless && { senderEmailAddress }),
      });
    };
  });

  test.each(['set', 'delete'])(
    '%s with a blank address is refused before sign-in',
    async (action) => {
      for (const blank of ['', '   ', '\u00a0\t']) {
        const result = await call(action, blank);
        expect(result.isError).toBe(true);
        expect(result.text).toMatch(/^Email address is required\./);
        expect(result.text).toContain('Next step: ');
      }
      expect(mockSignIn).not.toHaveBeenCalled();
      expect(graph.requests).toHaveLength(0);
    }
  );

  test.each([CLEAN, ` ${CLEAN} `])(
    'creating an override works when Graph names no sender (%j)',
    async (typed) => {
      nameless = true;
      const result = await call('set', typed);
      expect(result.isError).toBeUndefined();
      expect(result.text).toMatch(/^Created override!/);
      expect(result.text).toContain(`<${CLEAN}>`);
      expect(result._meta.action).toBe('created');
    }
  );

  test('set says what was saved, not where mail will go', async () => {
    const { text } = await call('set', CLEAN, { classifyAs: 'other' });
    expect(text).toContain('was saved for **Other**');
    expect(text).toContain('personal account');
    expect(text).not.toMatch(/always/);
  });

  // An old override saved with spaces is left alone, and named.
  test.each([
    ['both saved, padded typed', [` ${CLEAN}`, CLEAN], ` ${CLEAN}`, 'PATCH o2'],
    ['both saved, clean typed', [` ${CLEAN}`, CLEAN], CLEAN, 'PATCH o2'],
    ['clean saved, padded typed', [CLEAN], `${CLEAN}  `, 'PATCH o1'],
    ['only padded saved', [` ${CLEAN}`], ` ${CLEAN}`, 'POST new'],
  ])(
    'set uses the trimmed address only: %s',
    async (_, saved, typed, write) => {
      save(...saved);
      const { text } = await call('set', typed);
      expect(done()).toEqual([write]);
      expect(
        /Another override for this address is still there: \*\*Other\*\* \(saved with extra spaces\)\./.test(
          text
        )
      ).toBe(saved.includes(` ${CLEAN}`));
      expect(JSON.parse(writes()[0].body).senderEmailAddress.address).toBe(
        CLEAN
      );
    }
  );

  test.each([
    ['padded saved, typed the same', [` ${CLEAN}`], ` ${CLEAN}`, 'o1'],
    ['padded saved, clean typed', [` ${CLEAN} `], CLEAN, 'o1'],
    ['padded saved, other spaces typed', [` ${CLEAN}`], `${CLEAN}  `, 'o1'],
    ['clean saved, padded typed', [CLEAN], ` ${CLEAN}`, 'o1'],
    ['case differs', [` ${CLEAN}`], CLEAN.toUpperCase(), 'o1'],
    ['both saved, clean typed', [` ${CLEAN}`, CLEAN], CLEAN, 'o2'],
    ['both saved, padded typed', [CLEAN, ` ${CLEAN}`], ` ${CLEAN}`, 'o2'],
    ['both saved, other spaces', [` ${CLEAN}`, CLEAN], `${CLEAN}  `, 'o2'],
  ])('delete: %s', async (_, saved, typed, id) => {
    save('other@example.com', ...saved);
    overrides[0].id = 'unrelated';
    overrides.slice(1).forEach((o, i) => {
      o.id = `o${i + 1}`;
    });
    const result = await call('delete', typed);
    expect(result.isError).toBeUndefined();
    expect(done()).toEqual([`DELETE ${id}`]);
    const removed = saved[Number(id.slice(1)) - 1];
    const spaces = removed === CLEAN ? '' : ' (saved with extra spaces)';
    expect(result.text).toMatch(/^Removed override for /);
    expect(result.text).toContain(`${typed.trim()}${spaces}. `);
    // Mail follows the normal rules again only once no override is left.
    expect(/normal Focused Inbox rules/.test(result.text)).toBe(
      saved.length === 1
    );
    expect(/Another override for this address/.test(result.text)).toBe(
      saved.length === 2
    );
  });

  test.each([CLEAN, `  ${CLEAN}`])(
    'delete refuses to choose between two padded overrides (%j typed)',
    async (typed) => {
      save(` ${CLEAN}`, `${CLEAN} `);
      const result = await call('delete', typed);
      expect(result.isError).toBe(true);
      expect(result.text).toContain(`- \`" ${CLEAN}"\` (Other)`);
      expect(result.text).toContain(`- \`"${CLEAN} "\` (Other)`);
      expect(result.text).toMatch(/Next step: /);
      expect(writes()).toHaveLength(0);

      // Either one, passed as listed, is removed.
      await call('delete', `${CLEAN} `);
      expect(done()).toEqual(['DELETE o2']);
    }
  );

  test('set reports the classification Graph saved, and warns if it differs', async () => {
    answer = (req, res) =>
      json(
        res,
        req.method === 'GET'
          ? { value: [] }
          : { id: 'o1', classifyAs: 'focused' }
      );
    const differs = await call('set', CLEAN, { classifyAs: 'other' });
    expect(differs.isError).toBeUndefined();
    expect(differs.text).toContain('was saved for **Focused inbox**');
    expect(differs.text).toMatch(/Warning\*\*: .*\*\*Other\*\* was asked for/);
    const same = await call('set', CLEAN, { classifyAs: 'focused' });
    expect(same.text).not.toContain('Warning');
  });

  test.each(['minimal', 'standard', 'full'])(
    'list (%s) does not say always',
    async (outputVerbosity) => {
      save(CLEAN, 'boss@example.com');
      overrides[1].classifyAs = 'focused';
      const { text } = await run('manage-focused-inbox', { outputVerbosity });
      expect(text).toMatch(/^## Focused$/m);
      expect(text).toMatch(/^## Other$/m);
      expect(text).not.toMatch(/always/i);
    }
  );

  test('delete with no match says how to find the saved ones', async () => {
    save('other@example.com');
    const result = await call('delete', ` ${CLEAN}`);
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/^No override found for news@example\.com\./);
    expect(result.text).toMatch(/Next step: .*action=list/);
    expect(writes()).toHaveLength(0);
  });
});

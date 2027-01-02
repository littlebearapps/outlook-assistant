/**
 * CSV exports opened by a spreadsheet that splits on semicolons or tabs
 * (#590), as Excel does where the comma is the decimal sign: no cell may start
 * with a formula character, whichever of the three separators is used.
 */
jest.setTimeout(60_000);

const { expectLinear } = require('../helpers/linear-time');

jest.mock('../../utils/graph-api');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const { tokenStorage } = require('../../auth');
const graph = require('../../utils/graph-api');
const { escapeCSV } = require('../../utils/response-formatter');

const call = createRequestHandler(TOOLS);

/**
 * The cells of `text`, read as a spreadsheet reads them: a quote opens a
 * quoted cell only at its start, and what follows the closing quote is added
 * to the cell as it is.
 */
function cellsOf(text, separator) {
  const cells = [];
  let cell = '';
  let state = 'start'; // start, open (inside quotes) or plain
  const end = () => {
    cells.push(cell);
    cell = '';
    state = 'start';
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (state === 'open') {
      if (char !== '"') cell += char;
      else if (text[i + 1] === '"') cell += text[++i];
      else state = 'plain';
    } else if (char === separator || char === '\n' || char === '\r') {
      end();
    } else if (state === 'start' && char === '"') {
      state = 'open';
    } else {
      cell += char;
      state = 'plain';
    }
  }
  end();
  return cells;
}

const SEPARATORS = [
  ['a comma', ','],
  ['a semicolon', ';'],
  ['a tab', '\t'],
];
const formulas = (text, separator) =>
  cellsOf(text, separator).filter((cell) => /^[=+\-@＝＋－＠]/.test(cell));

const HOSTILE = [
  '=1+2',
  'memo;=1+2;end',
  'memo, x;=1+2;end',
  'memo;;+1+2',
  'memo;-1+2',
  'memo;@SUM(1)',
  'memo\t=1+2\tend',
  'memo;\t=1+2',
  '\t=1+2',
  '\n=1+2',
  'line\n=1+2;end',
  'line\r\n=1+2',
  // The doubled quote opens and closes at once, so the formula comes first.
  'memo;"=1+2&";end',
  'memo\t"=1+2&"\tend',
  'memo;"""=1+2',
  ';=1',
  '＝1+2',
  'memo;＋1',
  'memo\t"－1"',
  'line\r\n＠SUM(1)',
  'memo;"""＝1',
];

describe('escapeCSV', () => {
  test.each(HOSTILE)('%j gives no formula cell', (value) => {
    const row = ['id', value, value, 'end'].map(escapeCSV).join(',');
    for (const [, separator] of SEPARATORS) {
      expect(formulas(row, separator)).toEqual([]);
    }
  });

  test.each([
    ['memo;=1+2;end', "memo;'=1+2;end"],
    ['memo, x;=1+2;end', `"memo, x;'=1+2;end"`],
    ['memo;"=1+2"', `"memo;'""=1+2"""`],
    ['a;-5', "a;'-5"],
    ['Thanks ;-)', "Thanks ;'-)"],
    ['＝1', `"'＝1"`],
    ['＋1', `"'＋1"`],
    ['－1', `"'－1"`],
    ['＠田中', `"'＠田中"`],
    ['a;＝1\t＋2\r－3\n＠4', `"a;'＝1\t'＋2\r'－3\n'＠4"`],
    ['a;"＝1"', `"a;'""＝1"""`],
    ['a\t"＋2\n"－3\r"＠4', `"a\t'""＋2\n'""－3\r'""＠4"`],
  ])('%j becomes %j: one apostrophe, nothing else', (value, expected) => {
    expect(escapeCSV(value)).toBe(expected);
  });

  test.each([
    'Re: Q3; = plan',
    'a; -5',
    'Agenda; minutes; actions',
    'Smith; Jones',
    'x;y=1;z+2',
    'Q1-Q3; budget',
    'a=b',
    'R&D | -5%',
    'done;',
    '価格＝100',
    'a；＝1',
  ])('%j is unchanged', (value) => {
    expect(escapeCSV(value)).toBe(value);
  });

  test('values of random pieces: no formula cell, and only apostrophes added', () => {
    const pieces = [
      '=',
      '+',
      '-',
      '@',
      '＝',
      '＋',
      '－',
      '＠',
      ';',
      ',',
      '\t',
      '\n',
      '\r',
      '"',
      ' ',
      'a',
    ];
    let seed = 590;
    const next = (n) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    for (let i = 0; i < 20000; i++) {
      const values = Array.from({ length: 3 }, () =>
        Array.from({ length: next(9) }, () => pieces[next(pieces.length)]).join(
          ''
        )
      );
      const row = ['id', ...values, 'end'].map(escapeCSV).join(',');
      for (const [, separator] of SEPARATORS) {
        expect([values, formulas(row, separator)]).toEqual([values, []]);
      }
      const read = cellsOf(row, ',').slice(1, -1);
      expect(read.map((cell) => cell.replace(/'/g, ''))).toEqual(values);
    }
  });

  test.each([';', '"', ';"', '\t', ';" ', ';"＝'])(
    'stays linear on %j',
    async (piece) => {
      for (const prefix of ['', ';']) {
        await expectLinear((n) => prefix + piece.repeat(n), 200000, escapeCSV);
      }
    }
  );
});

describe('every CSV export', () => {
  const EMAIL = {
    id: 'm1',
    subject: '＝予算;=1+2;end',
    from: {
      emailAddress: {
        name: '＠田中;=HYPERLINK("x")',
        address: 's@example.com',
      },
    },
    toRecipients: [
      { emailAddress: { name: 'Jo', address: 'jo@example.com' } },
      { emailAddress: { name: 'x\t+1', address: 'x@example.com' } },
    ],
    ccRecipients: [
      { emailAddress: { name: 'y;"=1&"', address: 'y@example.com' } },
    ],
    receivedDateTime: '2026-03-01T10:00:00Z',
    body: { contentType: 'text', content: 'hi' },
    hasAttachments: false,
  };
  let outputDir;

  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
    graph.callGraphAPI
      .mockReset()
      .mockImplementation((_t, _m, endpoint) =>
        Promise.resolve(
          endpoint.endsWith('/messages') ? { value: [EMAIL] } : EMAIL
        )
      );
    outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-590-'));
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(outputDir, { recursive: true, force: true });
  });

  test.each([
    ['message', { id: 'm1' }],
    ['messages', { emailIds: ['m1'] }],
    ['conversation', { conversationId: 'c1' }],
  ])('target=%s', async (target, args) => {
    const params = {
      name: 'export',
      arguments: { target, format: 'csv', outputDir, ...args },
    };
    const result = await call({ method: 'tools/call', params, id: 1 });
    expect(result.isError).toBeUndefined();
    const [name] = fs.readdirSync(outputDir);
    const text = fs.readFileSync(path.join(outputDir, name), 'utf8');
    for (const [, separator] of SEPARATORS) {
      expect(formulas(text, separator)).toEqual([]);
    }
    // Read with commas, as written, each row still has its nine values.
    const cells = cellsOf(text, ',');
    expect(cells).toHaveLength(18);
    expect(cells.slice(10, 12)).toEqual([
      "'＝予算;'=1+2;end",
      `'＠田中;'=HYPERLINK("x") <s@example.com>`,
    ]);
  });
});

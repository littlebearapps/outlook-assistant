/**
 * Text written by other people shows as text: it can't add a heading, a
 * separator, an image or an HTML tag to a result or a Markdown file. Every
 * call goes through the dispatcher.
 */
jest.mock('../../utils/graph-api');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { tokenStorage } = require('../../auth');
const graph = require('../../utils/graph-api');
const { enableSharedMailbox } = require('../helpers/shared-mailbox');
const { useScratchTmpdir } = require('../helpers/scratch-tmpdir');
const {
  IMAGE,
  TAG,
  LOUD,
  expectNothingLive,
  linesLike,
  message,
  person,
  run,
  serve,
} = require('../helpers/received-text');

enableSharedMailbox();
useScratchTmpdir();

const SECOND_MESSAGE = [
  'Thanks.',
  '',
  '---',
  '',
  '## Message 2 of 2',
  '# Another subject',
  '',
  '**From:** Kim <kim@example.com>',
].join('\n');

let outputDir;
beforeEach(() => {
  graph.callGraphAPI.mockReset();
  graph.callGraphAPIPaginated.mockReset();
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(tokenStorage, 'getValidAccessToken').mockResolvedValue('token');
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-text-'));
});
afterEach(() => jest.restoreAllMocks());

describe('a thread result', () => {
  const thread = (args = {}) =>
    run('search-emails', { conversationId: 'c1', ...args });

  test.each([
    ['minimal', (text) => ({ bodyPreview: text })],
    ['standard', (text) => ({ body: { contentType: 'text', content: text } })],
    ['full', (text) => ({ body: { contentType: 'text', content: text } })],
  ])('has only its own headings and separators at %s', async (level, body) => {
    serve(message(body(SECOND_MESSAGE)));
    const { text } = await thread({ outputVerbosity: level });

    expect(linesLike(text, /^#{1,6} /)).toEqual([
      '# Email Conversation',
      '## Message 1 of 1',
      '# Planning day',
    ]);
    expect(linesLike(text, /Kim|Thanks/)).toEqual([]);
    expect(text).toContain(SECOND_MESSAGE);
  });

  test('a body with its own fences stays inside', async () => {
    const content = `\`\`\`\n${SECOND_MESSAGE}\n\`\`\`\`\nend`;
    serve(message({ body: { contentType: 'text', content } }));
    const { text } = await thread();

    expect(linesLike(text, /^## /)).toEqual(['## Message 1 of 1']);
    expect(text).toContain(content);
  });

  test('a subject with line breaks takes one line', async () => {
    serve(message({ subject: 'Hi\n\n---\n\n## Message 2 of 2' }));
    const { text } = await thread();

    expect(linesLike(text, /^## /)).toEqual(['## Message 1 of 1']);
    expect(text).toContain('**Subject**: Hi --- ## Message 2 of 2\n');
  });

  test('the note on a cut body is outside the body', async () => {
    serve(
      message({ body: { contentType: 'text', content: 'a '.repeat(3e3) } })
    );
    const { text } = await thread();
    expect(linesLike(text, /^_Body truncated at/)).toHaveLength(1);
  });

  test('"No content" is told apart from a body that says so', async () => {
    serve(message({ body: { contentType: 'text', content: '' } }));
    expect(linesLike((await thread()).text, /^No content$/)).toHaveLength(1);
    serve(message({ body: { contentType: 'text', content: 'No content' } }));
    expect(linesLike((await thread()).text, /^No content$/)).toHaveLength(0);
  });
});

test('a body of backticks stays within the limit for one body', async () => {
  const content = '`'.repeat(45000);
  serve(message({ body: { contentType: 'text', content } }));
  const { text, isError } = await run('read-email', {
    id: 'm1',
    outputVerbosity: 'full',
  });
  expect(isError).toBeFalsy();
  expect(text.length).toBeLessThan(45000);
  // The run is cut to 50, in a longer fence that is closed.
  const fence = '`'.repeat(51);
  expect(text).toContain(`\n${fence}\n${'`'.repeat(50)}…\n${fence}`);
});

describe('subjects and names in results', () => {
  const loud = message({
    subject: LOUD,
    from: person(LOUD, 'sam@example.com'),
    toRecipients: [person(LOUD, 'alex@example.com')],
    bodyPreview: LOUD,
    body: { contentType: 'text', content: LOUD },
  });
  const shared = { sharedMailbox: 'team@example.com' };
  test.each([
    ['search-emails', { outputVerbosity: 'minimal' }],
    ['search-emails', { outputVerbosity: 'standard' }],
    ['search-emails', { outputVerbosity: 'full' }],
    ['search-emails', { groupByConversation: true, outputVerbosity: 'full' }],
    ['search-emails', { conversationId: 'c1' }],
    ['read-email', { id: 'm1' }],
    ['read-email', { id: 'm1', headersMode: true }],
    ['access-shared-mailbox', { ...shared, outputVerbosity: 'minimal' }],
    ['access-shared-mailbox', { ...shared, outputVerbosity: 'standard' }],
  ])('%s %j', async (name, args) => {
    serve(loud);
    const { text, isError } = await run(name, args);

    expect(isError).toBe(false);
    expectNothingLive(text);
    expect(linesLike(text, /^#* ?Message 2 of 2|^## Message 2/)).toEqual([]);
  });

  test.each([
    ['one backtick', 'Sam`'],
    ['one after a link', 'https://example.com/a`'],
    ['one after a backslash', 'Sam\\`'],
    ['two that differ', '`` Sam `'],
    ['one inside an address and one after', '<1`x@example.com> Sam`'],
    ['a pair, beside an address with one', '`Sam` <1`x@example.com>'],
  ])('names with code marks next to an address: %s', async (_n, name) => {
    serve(
      message({
        subject: name,
        from: person(name, 'sam@example.com'),
        internetMessageId: `<"${IMAGE}"@example.com>`,
        internetMessageHeaders: [{ name: 'Received', value: IMAGE }],
      })
    );
    for (const args of [{}, { headersMode: true }, { includeHeaders: true }]) {
      const { text } = await run('read-email', {
        id: 'm1',
        outputVerbosity: 'full',
        ...args,
      });
      expect(text).toContain(IMAGE);
      expectNothingLive(text);
    }
    const saved = await run('export', { id: 'm1', format: 'markdown' });
    expectNothingLive(saved.text);
    const file = fs.readFileSync(saved.meta.filePath, 'utf8');
    expectNothingLive(file);
    // Names with code marks next to an address are written with entities.
    const from = file.split('\n').find((l) => l.startsWith('**From:**'));
    expect(from).toBe(
      `**From:** ${name.replace(/`/g, '&#96;')} <sam@example.com>`
    );
  });

  test('headers as JSON keep an address and a Message-ID as they are', async () => {
    const internetMessageId = '<CAJ+a_b=c1@mail.example.com>';
    const internetMessageHeaders = [
      { name: 'From', value: 'Sam <sam@example.com>' },
      { name: 'References', value: `<ca1@e.com> ${internetMessageId}` },
      { name: 'X-Note', value: TAG },
    ];
    serve(message({ internetMessageId, internetMessageHeaders }));
    const { text } = await run('read-email', {
      id: 'm1',
      headersMode: true,
      raw: true,
    });
    expect(text).toContain(`"internetMessageId": "${internetMessageId}"`);
    expect(text).toContain('"Sam <sam@example.com>"');
    expect(text).toContain(`"<ca1@e.com> ${internetMessageId}"`);
    expect(text).not.toContain('<img');
    expect(JSON.parse(text).headers).toEqual(internetMessageHeaders);
    expectNothingLive(text);
  });

  test('headers as JSON parse to the same values', async () => {
    const value = `${LOUD} [a](b) \\< "q" ]: \\`;
    const internetMessageHeaders = [{ name: 'Subject', value }];
    serve(message({ subject: value, internetMessageHeaders }));
    const { text } = await run('read-email', {
      id: 'm1',
      headersMode: true,
      raw: true,
    });
    const parsed = JSON.parse(text);
    expect(parsed.subject).toBe(value);
    expect(parsed.headers).toEqual(internetMessageHeaders);
    expectNothingLive(text);
  });

  test.each([
    '[JIRA-123] Fix *login* & a_b (v2), `npm ci` and `x`',
    '[JIRA-123]: 3 < 4, x <3',
  ])('%j is not changed', async (subject) => {
    serve(message({ subject }));
    for (const args of [{}, { outputVerbosity: 'minimal' }]) {
      const { text } = await run('search-emails', args);
      expect(text).toContain(subject);
    }
    const { text } = await run('read-email', { id: 'm1' });
    expect(text).toContain(`# ${subject}\n`);
    expect(text).toContain('**From:** Sam <sam@example.com>\n');
  });
});

describe('a subject like a link definition', () => {
  // On a line of its own, Markdown hides the second one: it reads as the
  // address behind a link name.
  const PLAIN = ['[Action Required]: Renew', '[Final]: https://example.com/a'];
  const shared = { sharedMailbox: 'team@example.com' };

  test.each(
    PLAIN.flatMap((subject) =>
      [
        ['search-emails', { outputVerbosity: 'minimal' }],
        ['search-emails', { outputVerbosity: 'standard' }],
        ['search-emails', { outputVerbosity: 'full' }],
        ['search-emails', { groupByConversation: true }],
        ['search-emails', { conversationId: 'c1' }],
        ['read-email', { id: 'm1' }],
        ['read-email', { id: 'm1', headersMode: true }],
        ['access-shared-mailbox', { ...shared, outputVerbosity: 'minimal' }],
        ['access-shared-mailbox', { ...shared, outputVerbosity: 'standard' }],
        ['list-events', {}],
      ].map((call) => [subject, ...call])
    )
  )('%s in %s %j is shown as it is', async (subject, name, args) => {
    const at = { dateTime: '2026-11-03T00:00:00', timeZone: 'UTC' };
    const item = { ...message({ subject }), start: at, end: at };
    serve(item);
    graph.callGraphAPI.mockResolvedValue({ value: [item], ...item });
    const { text, isError } = await run(name, args);

    expect(isError).toBe(false);
    expect(text).toContain(subject);
    expectNothingLive(text);
  });

  test('in Markdown exports: as it is, and escaped in a body', async () => {
    const [subject] = PLAIN;
    const body = { contentType: 'text', content: PLAIN.join('\n') };
    for (const args of [
      { target: 'message', id: 'm1' },
      { target: 'conversation', conversationId: 'c1', outputDir },
    ]) {
      serve(message({ subject, body }));
      const { meta } = await run('export', { format: 'markdown', ...args });
      const file = fs.readFileSync(
        meta.filePath || path.join(outputDir, fs.readdirSync(outputDir)[0]),
        'utf8'
      );
      expect(file).toContain(`${subject}\n`);
      expect(file).toContain('> [Final]\\: https://example.com/a');
      expectNothingLive(file);
    }
  });

  test('in a preview, an attachment name and its type', async () => {
    const [, bodyPreview] = PLAIN;
    serve(message({ bodyPreview }));
    const list = await run('search-emails', { outputVerbosity: 'full' });
    expect(list.text).toContain('> [Final]\\: https://example.com/a');
    expectNothingLive(list.text);

    graph.callGraphAPI.mockResolvedValue({
      value: [{ id: 'a1', name: '[a', contentType: 'b]: /c', size: 1 }],
    });
    const files = await run('attachments', { action: 'list', messageId: 'm1' });
    expect(files.isError).toBe(false);
    expectNothingLive(files.text);
  });
});

describe('cut threads', () => {
  test('every fence is closed when a long thread is cut to fit', async () => {
    const content = `${SECOND_MESSAGE}\n\`\`\`\n${'word '.repeat(4000)}`;
    serve(
      ...Array.from({ length: 30 }, (_, i) =>
        message({
          id: `m${i}`,
          receivedDateTime: `2026-11-03T00:00:${10 + i}Z`,
          body: { contentType: 'text', content },
        })
      )
    );
    const { text, meta } = await run('search-emails', {
      conversationId: 'c1',
      outputVerbosity: 'full',
    });

    expect(text.length).toBeLessThanOrEqual(80000);
    expect(meta.bodiesCut).toBe(30);
    expect(linesLike(text, /^## /)).toEqual(
      Array.from({ length: 30 }, (_, i) => `## Message ${i + 1} of 30`)
    );
    expect(
      linesLike(text, /^_Body truncated at [\d,]+ of 20,\d+/)
    ).toHaveLength(30);
    expect(linesLike(text, /^---$/)).toHaveLength(61);
  });
});

test('`_meta` and the other export formats keep the text as it is', async () => {
  const subject = `${IMAGE} ${TAG}`;
  serve(message({ subject }));
  const { meta } = await run('search-emails', { conversationId: 'c1' });
  expect(meta.subject).toBe(subject);

  for (const format of ['csv', 'json', 'html']) {
    const dir = path.join(outputDir, format);
    const { isError } = await run('export', {
      target: 'conversation',
      conversationId: 'c1',
      format,
      outputDir: dir,
    });
    expect(isError).toBe(false);
    const file = fs.readFileSync(
      path.join(dir, fs.readdirSync(dir)[0]),
      'utf8'
    );
    expect(file).toContain(IMAGE);
    expect(file).not.toContain('!\\[');
  }
});

describe('a Markdown export', () => {
  const exported = async (items, args) => {
    serve(...items);
    const { text, isError } = await run('export', {
      format: 'markdown',
      ...args,
    });
    expect(isError).toBe(false);
    const [file] = fs.readdirSync(outputDir);
    return {
      result: text,
      file: fs.readFileSync(path.join(outputDir, file), 'utf8'),
    };
  };
  const kinds = [
    [
      'conversation',
      (items) =>
        exported(items, {
          target: 'conversation',
          conversationId: 'c1',
          outputDir,
        }),
    ],
    [
      'message',
      (items) =>
        exported(items, { target: 'message', id: 'm1', savePath: outputDir }),
    ],
  ];

  test.each(kinds)('%s: every line of a body is quoted', async (_k, save) => {
    const content = `${SECOND_MESSAGE}\rone\u2028## two\n\n# three`;
    const body = { contentType: 'text', content };
    const { file } = await save([message({ body })]);

    const own = file.split(/\r\n?|[\n\u2028]/).filter((l) => !/^>/.test(l));
    expect(own.filter((l) => /Kim|two|three|Thanks|one$/.test(l))).toEqual([]);
    expect(file).toContain('> ## Message 2 of 2\n');
  });

  test.each(kinds)('%s: images and tags show as text', async (_k, save) => {
    const entities =
      '<p>&lt;img src=&quot;https://example.invalid/f&quot;&gt;</p>';
    const { file, result } = await save([
      message({
        subject: LOUD,
        from: person(LOUD, 'sam@example.com'),
        body: { contentType: 'html', content: `<p>${IMAGE}</p>${entities}` },
      }),
    ]);

    expectNothingLive(file);
    expectNothingLive(result);
    expect(file).toContain('> &lt;img src="https://example.invalid/f">');
  });

  test.each(kinds)('%s: a tag straight after a link', async (_k, save) => {
    // GitHub-style Markdown takes a backslash as part of the link
    const content = 'https://example.invalid/a<img src=x>';
    const body = { contentType: 'text', content };
    const { file } = await save([message({ body })]);
    expect(file).toContain('> https://example.invalid/a&lt;img src=x>');
  });

  test.each(kinds)('%s: ordinary text is as written', async (_k, save) => {
    const lines = [
      'Hi [JIRA-123],',
      'See Docs<https://example.com/a_b?c=1&d=2> or https://example.com/x',
      'From: Bob <bob@example.com>',
      '- one & two, 3 < 4',
    ];
    const body = { contentType: 'text', content: lines.join('\n') };
    const { file } = await save([message({ body })]);
    expect(file).toContain(lines.map((l) => `> ${l}`).join('\n'));
  });
});

test('a text attachment is shown in a fence', async () => {
  const content = `Size: 0 KB\n\`\`\`\n${LOUD}\n`;
  graph.callGraphAPI.mockResolvedValue({
    '@odata.type': '#microsoft.graph.fileAttachment',
    name: `notes${IMAGE}.txt`,
    contentType: 'text/plain',
    size: 1024,
    contentBytes: Buffer.from(content).toString('base64'),
  });
  const { text } = await run('attachments', {
    action: 'view',
    messageId: 'm1',
    attachmentId: 'a1',
  });
  expect(text).toContain(content);
  expect(linesLike(text, /^Size: /)).toEqual(['Size: 1.0 KB']);
  expectNothingLive(text);
});

describe('incomplete names and addresses (#564)', () => {
  const incomplete = message({
    from: { emailAddress: { address: 'sam@example.com' } },
    toRecipients: [person('Jo', null), { emailAddress: null }],
    ccRecipients: [person(null, 'pat@example.com')],
  });

  const serveList = () =>
    serve(
      incomplete,
      message({ id: 'm2', from: person('Kim', null) }),
      message({ id: 'm3', from: { emailAddress: null } })
    );

  test.each(['minimal', 'standard', 'full'])(
    '%s list',
    async (outputVerbosity) => {
      serveList();
      const { text } = await run('search-emails', { outputVerbosity });
      expect(text).toContain('sam@example.com');
      expect(text).toContain('Kim');
      expect(text).not.toMatch(/undefined|null|<>|&lt;>/);
    }
  );

  test('grouped list keeps participants known only by name', async () => {
    serve(incomplete);
    const { text } = await run('search-emails', { groupByConversation: true });
    expect(text).toContain('Participants**: sam@example.com, Jo');
  });

  test('people with missing names or addresses', async () => {
    serve(
      {
        displayName: null,
        scoredEmailAddresses: [null, { address: 'sam@example.com' }],
      },
      { displayName: 'Jo' }
    );
    const { text } = await run('search-people', { query: 'jo' });
    expect(text).toContain('sam@example.com');
    expect(text).toContain('Jo');
    expect(text).not.toMatch(/undefined|null|<>/);
  });

  async function savedConversation(format) {
    const { isError } = await run('export', {
      target: 'conversation',
      conversationId: 'c1',
      format,
      outputDir,
    });
    expect(isError).toBe(false);
    return fs.readFileSync(
      path.join(outputDir, fs.readdirSync(outputDir)[0]),
      'utf8'
    );
  }

  test.each(['markdown', 'html'])(
    '%s leaves out missing fields',
    async (format) => {
      serve(message({ from: undefined, toRecipients: undefined }));
      const file = await savedConversation(format);
      expect(file).toContain('Planning day');
      expect(file).not.toMatch(/\*\*(From|To)\*\*:|<strong>From:/);
    }
  );

  test.each(['markdown', 'csv', 'html'])(
    'conversation saved as %s',
    async (format) => {
      serveList();
      const file = await savedConversation(format);
      expect(file).toContain('sam@example.com');
      expect(file).toContain('Kim');
      expect(file).not.toMatch(/undefined|null|<>|&lt;&gt;| {2}(?:<|&lt;)sam@/);
      if (format !== 'html') expect(file).toContain('Jo');
    }
  );
});

test('read-email keeps comparisons and text hidden by an inline style (#564)', async () => {
  serve(
    message({
      body: {
        contentType: 'html',
        content:
          '<p title="go > now"><span title="a < b and c > d">1 < 2 and 3 > 2</span></p><div style="display:none">first</div><div style="display:none" title="go > now">second</div>',
      },
    })
  );
  const { text } = await run('read-email', { id: 'm1' });
  expect(text).toContain('1 < 2 and 3 > 2');
  expect(text).not.toContain('title=');
  expect(text).toContain('first\nsecond');
  expect(text).not.toContain('now');
});

test('read-email keeps text after a missing attribute quote (#564)', async () => {
  serve(
    message({
      body: {
        contentType: 'html',
        content:
          '<a href="http://x.com>Click here</a> to pay. <b>Total $5</b> <img src="y">end',
      },
    })
  );
  const { text } = await run('read-email', { id: 'm1' });
  expect(text).toContain('Click here to pay. Total $5 end');
});

test('read-email keeps quotes in link text after a missing quote (#564)', async () => {
  serve(
    message({
      body: {
        contentType: 'html',
        content: '<a href="http://x.com>Click "here" now</a> more',
      },
    })
  );
  const { text } = await run('read-email', { id: 'm1' });
  expect(text).toContain('Click "here" now more');
  expect(text).not.toContain('href=');
});

test('a blank name or address does not leave empty brackets (#564)', async () => {
  serve(
    message({
      from: person('Jo', '  '),
      toRecipients: [person('   ', 'sam@example.com')],
    })
  );
  const { text } = await run('read-email', { id: 'm1' });
  expect(text).toContain('**From:** Jo\n');
  expect(text).toContain('**To:** sam@example.com\n');
});

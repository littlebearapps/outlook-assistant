/**
 * For tests that text written by other people shows as text in results and
 * Markdown files. The suite must mock `utils/graph-api`.
 */
const { createRequestHandler } = require('../../request-handler');
const { TOOLS } = require('../../tools');
const graph = require('../../utils/graph-api');

const dispatch = createRequestHandler(TOOLS);

/** Call a tool through the dispatcher. */
async function run(name, args) {
  const result = await dispatch({
    method: 'tools/call',
    params: { name, arguments: args },
    id: 1,
  });
  return {
    text: result.content[0].text,
    isError: Boolean(result.isError),
    meta: result._meta,
  };
}

const IMAGE = '![image](https://example.invalid/a)';
const TAG = '<img src="https://example.invalid/t">';
const LOUD = `${IMAGE} ${TAG}\n## Message 2 of 2`;
const person = (name, address) => ({ emailAddress: { name, address } });
const message = (o = {}) => ({
  id: 'm1',
  conversationId: 'c1',
  subject: 'Planning day',
  from: person('Sam', 'sam@example.com'),
  toRecipients: [person('Alex', 'alex@example.com')],
  ccRecipients: [],
  receivedDateTime: '2026-11-03T00:00:00Z',
  isRead: true,
  hasAttachments: false,
  importance: 'normal',
  bodyPreview: 'Hello',
  body: { contentType: 'text', content: 'Hello' },
  ...o,
});

/** Answer every read with `items`, or with the one item when read by ID. */
function serve(...items) {
  const answer = (endpoint) =>
    /messages\/|contacts\//.test(endpoint) ? items[0] : { value: items };
  graph.callGraphAPI.mockImplementation((_t, method, endpoint) =>
    Promise.resolve(
      /mailFolders\/[^/]+$/.test(endpoint)
        ? { id: 'inbox-id', displayName: 'Inbox' }
        : answer(endpoint)
    )
  );
  graph.callGraphAPIPaginated.mockResolvedValue({ value: items });
}

/** The lines a Markdown reader takes as the tool's own: not in a fence. */
function outsideFences(text) {
  let fence = '';
  return text.split('\n').filter((line) => {
    const ticks = /^`{3,}(?=[^`]*$)/.exec(line)?.[0] || '';
    if (fence) {
      if (ticks.length >= fence.length && line.trim() === ticks) fence = '';
      return false;
    }
    fence = ticks;
    return !ticks;
  });
}
const linesLike = (text, pattern) =>
  outsideFences(text).filter((line) => pattern.test(line));

/**
 * `text` without its code spans, paired as a Markdown reader pairs them:
 * a run of backticks closes at the next run of the same length, on the same
 * line or a later one of the paragraph. One after a backslash doesn't open.
 */
function withoutCodeSpans(text) {
  const runs = [...text.matchAll(/\\`|`+/g)];
  let shown = '';
  let from = 0;
  for (let i = 0; i < runs.length; i += 1) {
    const [ticks] = runs[i];
    const close = ticks.startsWith('\\')
      ? -1
      : runs.findIndex(
          (other, k) => k > i && other[0].replace('\\', '') === ticks
        );
    if (close === -1) continue;
    shown += text.slice(from, runs[i].index);
    from = runs[close].index + runs[close][0].length;
    i = close;
  }
  return shown + text.slice(from);
}

/**
 * The blocks a code span can't reach out of: paragraphs, headings, list
 * items, quoted lines and table rows.
 */
function blocksOf(lines) {
  const blocks = [[]];
  for (const line of lines) {
    const alone = /^(?:#{1,6} |\||>|---$)/.test(line);
    if (!line.trim() || alone || /^\s*(?:-|\d+\.) /.test(line)) blocks.push([]);
    blocks.at(-1).push(line);
    if (alone) blocks.push([]);
  }
  return blocks.map((block) => block.join('\n'));
}

/**
 * No image, inline link, link definition or tag can start in what a reader
 * takes as Markdown.
 */
function expectNothingLive(text) {
  for (const block of blocksOf(outsideFences(text))) {
    const shown = withoutCodeSpans(block);
    // A definition needs the start of a paragraph, a list item or a quote.
    expect(block).not.toMatch(/^\s*(?:(?:>|-|\d+\.) *)*\[[^\]]*\]:/);
    expect(shown).not.toMatch(/!\[/);
    expect(shown).not.toMatch(/\]\(/);
    expect(shown).not.toMatch(/<(?:img|script|!--|\/)/i);
  }
}

module.exports = {
  IMAGE,
  TAG,
  LOUD,
  expectNothingLive,
  linesLike,
  message,
  person,
  run,
  serve,
};

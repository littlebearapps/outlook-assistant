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

/** No image, inline link or tag can start in what a reader takes as Markdown. */
function expectNothingLive(text) {
  const shown = outsideFences(text)
    .join('\n')
    .replace(/(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g, '');
  expect(shown).not.toMatch(/!\[/);
  expect(shown).not.toMatch(/\]\(/);
  expect(shown).not.toMatch(/<(?:img|script|!--|\/)/i);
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

/**
 * How much of a long thread one `conversationId` read puts in the chat (#526).
 *
 * Every message can carry a body of up to 40,000 characters, so a thread of a
 * hundred needs a limit of its own. The space is shared: only bodies longer
 * than an even share are cut, so every message keeps its start, which in a
 * reply is the new part (the quoted text comes after it). File exports have no
 * limit.
 */
const { DEFAULT_LIMITS } = require('../utils/response-formatter');

/** Below this many characters a body says too little to be worth its header. */
const MIN_BODY_CHARS = 200;

const lengthOf = (blocks) =>
  blocks.reduce((sum, block) => sum + block.length, 0);

/**
 * The highest whole number from `low` to `high` that passes; `low` if none does.
 */
function highest(low, high, passes) {
  let best = low;
  let from = low + 1;
  let to = high;
  while (from <= to) {
    const middle = Math.floor((from + to) / 2);
    if (passes(middle)) {
      best = middle;
      from = middle + 1;
    } else {
      to = middle - 1;
    }
  }
  return best;
}

/**
 * Shorten a thread to `limit` characters. If the headers alone take too much,
 * the oldest messages are left out; the newest is always kept.
 * @param {Array<{render: (maxBodyChars?: number) => string, isCutAt: (maxBodyChars: number) => boolean}>} messages -
 *   Oldest first, from `prepareEmailContent`
 * @param {number} limit
 * @param {(fitted: {cut: number, leftOut: number}) => string} startOf - The
 *   text above the messages, which says what was cut
 * @returns {{text: string, cut: number, leftOut: number}} The whole text, how
 *   many bodies were cut to fit, and how many messages aren't shown
 */
function fitThread(messages, limit, startOf) {
  const result = (blocks, fitted) => ({
    text: `${startOf(fitted)}${blocks.join('')}`,
    ...fitted,
  });
  const whole = result(
    messages.map((message) => message.render()),
    { cut: 0, leftOut: 0 }
  );
  if (whole.text.length <= limit) return whole;

  // Room for the longest start there can be
  const every = { cut: messages.length, leftOut: messages.length };
  const room = limit - startOf(every).length;

  const shortest = messages.map((message) => message.render(MIN_BODY_CHARS));
  let leftOut = 0;
  let length = lengthOf(shortest);
  while (length > room && leftOut < messages.length - 1) {
    length -= shortest[leftOut].length;
    leftOut += 1;
  }

  const kept = messages.slice(leftOut);
  const blocksAt = (cap) => kept.map((message) => message.render(cap));
  const cap = highest(
    MIN_BODY_CHARS,
    DEFAULT_LIMITS.maxFullBodyChars,
    (n) => lengthOf(blocksAt(n)) <= room
  );
  const cut = kept.filter(({ isCutAt }) => isCutAt(cap)).length;
  return result(blocksAt(cap), { cut, leftOut });
}

/**
 * What was cut from a thread, and how to get it.
 * @param {{cut: number, leftOut: number}} fitted
 * @param {string} conversationId
 * @param {string|null} sharedMailbox
 * @returns {string}
 */
function threadCutNote({ cut, leftOut }, conversationId, sharedMailbox) {
  const mailbox = sharedMailbox ? `, sharedMailbox=${sharedMailbox}` : '';
  const some = (n, one, many) => (n === 1 ? one : many.replace('#', n));
  const what = [
    cut && some(cut, '1 body is cut short', '# bodies are cut short'),
    leftOut &&
      some(
        leftOut,
        'the oldest message is left out',
        'the oldest # messages are left out'
      ),
  ].filter(Boolean);
  if (what.length === 0) return '';
  const limit = DEFAULT_LIMITS.maxThreadChars.toLocaleString('en-AU');
  const one = cut
    ? ` For more of one message, call read-email with its id${mailbox} and outputVerbosity=full.`
    : '';
  return `**Note**: This thread is longer than the ${limit} characters shown at once, so ${what.join(' and ')}.${one} For the whole thread, call export with target=conversation, conversationId=\`${conversationId}\`${mailbox} and format=markdown, which writes it to a file.`;
}

module.exports = { fitThread, threadCutNote };

/**
 * How much of a long thread one `conversationId` read puts in the chat (#526).
 *
 * Every message can carry a body of up to 40,000 characters, so a thread of a
 * hundred needs a limit of its own. The space is shared: only bodies longer
 * than an even share are cut, so every message keeps its start, which in a
 * reply is the new part (the quoted text comes after it). If that isn't
 * enough, long recipient and header lists are shortened, and then the oldest
 * messages are left out. File exports have no limit.
 */
const { DEFAULT_LIMITS, formatNumber } = require('../utils/response-formatter');

/** Below this many characters a body says too little to be worth its header. */
const MIN_BODY_CHARS = 200;

const textOf = (shown) => shown.map(({ text }) => text).join('');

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
 * @typedef {object} Shown - One message as text
 * @property {string} text
 * @property {boolean} bodyCut - Whether part of its body is left out
 * @property {boolean} recipientsCut - Whether some recipients are
 * @property {boolean} headersCut - Whether some of the email headers asked for are
 */

/**
 * Shorten a thread to `limit` characters. The newest message is always kept.
 * @param {Array<(options?: {maxBodyChars?: number, shortLists?: boolean}) => Shown>} messages -
 *   Oldest first, from `prepareEmailContent`
 * @param {number} limit
 * @param {(cuts: object|null) => string} startOf - The text above the
 *   messages, given what was cut to fit, or null when nothing was
 * @returns {{text: string, cuts: object}} The whole text, and what isn't in
 *   it: `bodies`, `recipients` and `headers` count the messages with that part
 *   shortened, `messages` those left out
 */
function fitThread(messages, limit, startOf) {
  const count = (shown, key) => shown.filter((message) => message[key]).length;
  const cutsIn = (shown) => ({
    bodies: count(shown, 'bodyCut'),
    recipients: count(shown, 'recipientsCut'),
    headers: count(shown, 'headersCut'),
    messages: messages.length - shown.length,
  });

  const whole = messages.map((render) => render());
  const text = `${startOf(null)}${textOf(whole)}`;
  if (text.length <= limit) return { text, cuts: cutsIn(whole) };

  // Room for the longest start there can be
  const n = messages.length;
  const most = { bodies: n, recipients: n, headers: n, messages: n };
  const room = limit - startOf(most).length;
  const fits = (shown) => textOf(shown).length <= room;

  // A cut comes with a note, so a short body can be shorter whole.
  const shortenerOf = (shortLists) => {
    const uncut = messages.map((render) => render({ shortLists }));
    return (maxBodyChars) =>
      messages.map((render, i) => {
        const cut = render({ shortLists, maxBodyChars });
        return cut.text.length < uncut[i].text.length ? cut : uncut[i];
      });
  };
  let shorten = shortenerOf(false);
  if (!fits(shorten(MIN_BODY_CHARS))) shorten = shortenerOf(true);

  const shortest = shorten(MIN_BODY_CHARS);
  let from = 0;
  let length = textOf(shortest).length;
  while (length > room && from < n - 1) {
    length -= shortest[from].text.length;
    from += 1;
  }

  const keptAt = (maxBodyChars) => shorten(maxBodyChars).slice(from);
  const maxBodyChars = highest(
    MIN_BODY_CHARS,
    DEFAULT_LIMITS.maxFullBodyChars,
    (chars) => fits(keptAt(chars))
  );
  const kept = keptAt(maxBodyChars);
  const cuts = cutsIn(kept);
  return { text: `${startOf(cuts)}${textOf(kept)}`, cuts };
}

/**
 * What was cut from a thread to make it fit, and how to get it.
 * @param {{bodies: number, recipients: number, headers: number, messages: number}} cuts -
 *   From `fitThread`
 * @param {string} conversationId
 * @param {string|null} sharedMailbox
 * @returns {string}
 */
function threadCutNote(cuts, conversationId, sharedMailbox) {
  const mailbox = sharedMailbox ? `, sharedMailbox=${sharedMailbox}` : '';
  const lists = (n, kind) =>
    n > 0 &&
    `${n} ${n === 1 ? 'message has' : 'messages have'} shortened ${kind} lists`;
  const what = [
    cuts.bodies > 0 &&
      `${cuts.bodies} ${cuts.bodies === 1 ? 'body is' : 'bodies are'} cut short`,
    lists(cuts.recipients, 'recipient'),
    lists(cuts.headers, 'header'),
    cuts.messages > 0 &&
      (cuts.messages === 1
        ? 'the oldest message is left out'
        : `the oldest ${cuts.messages} messages are left out`),
  ].filter(Boolean);
  const last = what.pop();
  const all = what.length > 0 ? `${what.join(', ')} and ${last}` : last;
  const limit = formatNumber(DEFAULT_LIMITS.maxThreadChars);
  const one =
    cuts.bodies > 0
      ? ` For more of one message, call read-email with its id${mailbox} and outputVerbosity=full.`
      : '';
  // The Markdown export has no BCC or email headers; the JSON one has both.
  const format =
    cuts.recipients > 0 || cuts.headers > 0
      ? 'format=json, which writes it to a file with every recipient and header'
      : 'format=markdown, which writes it to a file';
  return `**Note**: This thread is longer than the ${limit} characters shown at once, so ${all}.${one} For the whole thread, call export with target=conversation, conversationId=\`${conversationId}\`${mailbox} and ${format}.`;
}

module.exports = { fitThread, threadCutNote };

/**
 * The one way a result says how to reach older mail (#530). There is no page
 * cursor yet (#286), so it names an exact `receivedBefore`: the received time
 * of the oldest message read, in UTC and as Graph gives it, to the second.
 *
 * `receivedBefore` includes the whole second it names (`receivedBeforeBound`),
 * so nothing is skipped and what is shown from that second comes again. When
 * everything read is from one second the same date would give the same page
 * for ever, so the advice is then to raise the limit or, at its maximum, to
 * move on and say what that leaves out.
 */

const SECOND = 1000;

/**
 * The time span of messages read newest first.
 * @param {Array<{receivedDateTime?: string}>} rows
 * @param {{capped?: boolean}} [options] - capped: the read stopped at a limit
 *   of its own, so a higher `count` would read no further
 * @returns {{newest: number, oldest: number, capped: boolean}|null} - Whole
 *   seconds, a fraction left out; null when no row has a date
 */
function spanOf(rows, { capped = false } = {}) {
  let newest = -Infinity;
  let oldest = Infinity;
  for (const row of rows || []) {
    const time = Math.floor(Date.parse(row.receivedDateTime) / SECOND);
    if (Number.isNaN(time)) continue;
    newest = Math.max(newest, time);
    oldest = Math.min(oldest, time);
  }
  return newest === -Infinity ? null : { newest, oldest, capped };
}

/**
 * Of two reads, the one that ended sooner: from its end, nothing that either
 * left unread is skipped.
 */
function nearerSpan(a, b) {
  if (!a || !b) return a || b || null;
  return b.oldest > a.oldest ? b : a;
}

/**
 * @param {object|null} span - From `spanOf`
 * @param {object} [options]
 * @param {string} [options.raise] - How to raise the limit; '' at its maximum
 * @param {string} [options.param] - The date parameter's name
 * @param {string} [options.repeated] - What happens to an email read twice
 * @param {string} [options.read] - What the span is of, when all one second
 * @returns {{before?: string, setting?: string, advice: string,
 *   raiseOnly?: boolean}|null} `advice` is a clause such as "set …";
 *   `setting` the same without "set". `before` is the date only when following
 *   it skips nothing. `raiseOnly`: no date helps, only a higher limit.
 */
function olderMail(
  span,
  {
    raise = 'raise `count` (up to 50)',
    param = 'receivedBefore',
    repeated = 'may appear again',
    read = 'the emails read there',
  } = {}
) {
  if (!span) return null;
  const utc = (seconds) =>
    new Date(seconds * SECOND).toISOString().replace('.000Z', 'Z');
  const before = utc(span.oldest);
  const settingWith = (date, note) => `\`${param}: "${date}"\` (UTC; ${note})`;

  if (span.newest > span.oldest) {
    const setting = settingWith(
      before,
      `that second is included, so the last email ${repeated}`
    );
    return { before, setting, advice: `set ${setting}` };
  }
  const why = `${read} were all received in the same second, ${before}`;
  if (raise) {
    return {
      raiseOnly: true,
      advice: `${raise}: ${why}, so a date can't page past them yet`,
    };
  }
  const setting = settingWith(
    utc(span.oldest - 1),
    `that second is included; ${why}, so this skips any others from it`
  );
  return { setting, advice: `set ${setting}` };
}

module.exports = { spanOf, nearerSpan, olderMail };

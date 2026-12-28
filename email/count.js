/**
 * How many results a call returns: `search-emails` (#437), and the contact
 * and people listings (#582). The schemas of `search-emails` and
 * `manage-contact` give no limits, as some modes and actions ignore `count`:
 * a number below 1 is refused here, and one over the maximum is cut to it and
 * the result says so.
 */
const { toolError } = require('../utils/tool-error');

/** The most results one search-emails call returns. */
const MAX_COUNT = 50;

/**
 * Run a listing or search with a usable `count`.
 * @param {(args: object) => Promise<object>} handler
 * @param {object} args - Tool arguments; null means left out
 * @param {string[]} names - The parameters that set the count, first one wins
 * @param {object} [limits]
 * @param {number} [limits.max] - The most results one call returns
 * @param {boolean} [limits.whole] - Refuse what isn't a whole number (a
 *   fraction, Infinity) instead of rounding down
 * @returns {Promise<object>} the handler's response, or a refusal
 */
async function withCount(
  handler,
  args,
  names,
  { max = MAX_COUNT, whole = false } = {}
) {
  const name = names.find((n) => args[n] !== undefined && args[n] !== null);
  if (!name) return handler({ ...args, count: undefined });

  // Listing with 0 would read every page of the folder.
  const count = Math.floor(args[name]);
  if (count < 1 || (whole && !Number.isSafeInteger(args[name]))) {
    const need = whole ? 'a whole number of at least 1' : 'at least 1';
    return toolError(`\`${name}\` must be ${need} (got ${args[name]}).`, {
      nextStep: `Pass a whole number from 1 to ${max}, or leave \`${name}\` out for the default.`,
    });
  }

  const result = await handler({ ...args, count: Math.min(count, max) });
  if (count > max && !result.isError) {
    result.content[0].text += `\n\n> \`${name}\` ${args[name]} is over the maximum, so at most ${max} are returned.`;
  }
  return result;
}

module.exports = { MAX_COUNT, withCount };

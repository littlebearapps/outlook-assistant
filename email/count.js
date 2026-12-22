/**
 * How many results a `search-emails` call returns (#437). The schema gives no
 * limits, as some modes ignore `count`: a number below 1 is refused here, and
 * one over MAX_COUNT is cut to it and the result says so.
 */
const { toolError } = require('../utils/tool-error');

/** The most results one search-emails call returns. */
const MAX_COUNT = 50;

/**
 * Run a list, search or conversation listing with a usable `count`.
 * @param {(args: object) => Promise<object>} handler
 * @param {object} args - Tool arguments; null means left out
 * @param {string[]} names - The parameters that set the count, first one wins
 * @returns {Promise<object>} the handler's response, or a refusal
 */
async function withCount(handler, args, names) {
  const name = names.find((n) => args[n] !== undefined && args[n] !== null);
  if (!name) return handler({ ...args, count: undefined });

  // Listing with 0 would read every page of the folder.
  const count = Math.floor(args[name]);
  if (count < 1) {
    return toolError(`\`${name}\` must be at least 1 (got ${args[name]}).`, {
      nextStep: `Pass a whole number from 1 to ${MAX_COUNT}, or leave \`${name}\` out for the default.`,
    });
  }

  const result = await handler({ ...args, count: Math.min(count, MAX_COUNT) });
  if (count > MAX_COUNT && !result.isError) {
    result.content[0].text += `\n\n> \`${name}\` ${args[name]} is over the maximum, so at most ${MAX_COUNT} are returned.`;
  }
  return result;
}

module.exports = { MAX_COUNT, withCount };

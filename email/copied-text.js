/**
 * Searches for a subject or name copied from a result, where `inlineText`
 * writes a few characters differently.
 */
const { asStored } = require('../utils/response-formatter');

/**
 * Search for the text behind what a result shows, then for the text as given.
 * A subject can really hold `&lt;`, and nothing in the text says which one is
 * meant, so the second search runs when the first finds nothing. That first
 * one is the likelier: a result writes `<b>` as `&lt;b>`, and few subjects
 * hold that themselves. Text with none of those characters is searched for
 * once. A subject with both kinds in it is found by its other words only.
 * @template T
 * @param {object} terms - The search terms, by name
 * @param {string[]} names - Those that take a subject, a name or free text
 * @param {(terms: object) => Promise<T>} search
 * @param {(result: T) => boolean} found - Whether a result holds a match
 * @param {(result: T, other: T) => T} [combine] - What the first and second
 *   searches found, as one result; by default the second only if it found any
 * @returns {Promise<T>}
 */
async function searchCopied(terms, names, search, found, combine) {
  const stored = { ...terms };
  for (const name of names) {
    if (stored[name]) stored[name] = asStored(stored[name]);
  }
  const first = await search(stored);
  if (found(first) || names.every((name) => stored[name] === terms[name])) {
    return first;
  }
  const second = await search(terms);
  if (combine) return combine(first, second);
  return found(second) ? second : first;
}

module.exports = { searchCopied };

/**
 * Searches for a subject or name copied from a result, where `inlineText`
 * writes a few characters differently.
 */
const { asStored } = require('../utils/response-formatter');

/** Use the same terms for Graph, local matches and filter notes (#569). */
function trimSearchTerms({ from, to, subject }) {
  return {
    from: (from || '').trim(),
    to: (to || '').trim(),
    subject: (subject || '').trim(),
  };
}

/**
 * Search for the text as given and, only if that finds nothing, for the text
 * behind what a result shows. A subject can really hold `&lt;`, so the text
 * as given comes first: another message never takes the place of the one
 * asked for. Text with none of those characters is searched for once. A
 * subject that held some of them already and has others written by a result
 * (`<b> about &lt;b>`) is found neither way, only by its other words.
 * @template T
 * @param {object} terms - The search terms, by name
 * @param {string[]} names - Those that take a subject, a name or free text
 * @param {(terms: object) => Promise<T>} search
 * @param {(result: T) => boolean} found - Whether a result holds a match
 * @param {(result: T, both: T[]) => T} [noteBoth] - After two searches, adds
 *   what `both` did (in order) to the one that is returned
 * @returns {Promise<T>} The second result only if it found something
 */
async function searchCopied(
  terms,
  names,
  search,
  found,
  noteBoth = (result) => result
) {
  const first = await search(terms);
  if (found(first)) return first;
  const stored = { ...terms };
  for (const name of names) {
    if (stored[name]) stored[name] = asStored(stored[name]);
  }
  if (names.every((name) => stored[name] === terms[name])) return first;
  const second = await search(stored);
  return noteBoth(found(second) ? second : first, [first, second]);
}

module.exports = { searchCopied, trimSearchTerms };

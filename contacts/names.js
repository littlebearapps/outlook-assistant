/**
 * The names of a contact in an update (#533). Graph stores the display name,
 * first name and last name separately, but when the first name, last name or
 * company is sent without a display name, Outlook replaces the display name
 * with "first last". For a contact with neither, that is blank (measured on a
 * personal account). A display name sent along stays.
 */
const { inlineText, oneLine } = require('../utils/response-formatter');

const isBlank = (text) => !String(text ?? '').trim();

/**
 * What to read before an update, so a display name it doesn't mention isn't
 * lost: a new company says nothing about the name, and one cleared name may
 * have been the only one. A new first or last name is left to Outlook, and so
 * is clearing both, which asks for a contact without them.
 * @param {object} args - The update's fields
 * @returns {string[]} Graph fields; empty when no read is needed
 */
function namesToRead({ displayName, firstName, lastName, companyName }) {
  if (displayName !== undefined) return [];
  const names = [firstName, lastName].filter((name) => name !== undefined);
  if (names.length === 0) {
    return companyName === undefined ? [] : ['displayName'];
  }
  return names.length === 1 && isBlank(names[0])
    ? ['displayName', 'givenName', 'surname']
    : [];
}

/**
 * The display name to send back with an update that `namesToRead` covers.
 * @param {object} contact - As read before the update
 * @param {object} args - The update's fields
 * @returns {string|undefined} undefined when the contact has none, or has
 *   another name left that Outlook makes one from
 */
function displayNameToKeep(contact, { firstName, lastName }) {
  const other =
    (firstName !== undefined && contact.surname) ||
    (lastName !== undefined && contact.givenName);
  return isBlank(other || '') && !isBlank(contact.displayName)
    ? contact.displayName
    : undefined;
}

/** The words of a name, for comparing whole ones: "Ann" isn't in "Joann". */
const wordsOf = (name) =>
  ` ${oneLine(name)
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}'’-]+/gu, ' ')
    .trim()} `;

/**
 * What an update did to the names it wasn't given.
 * @param {object} contact - As Graph returned it after the write
 * @param {string[]} updatedFields
 * @returns {string} A paragraph for the result, or ''
 */
function namesNote(contact, updatedFields) {
  const passed = (field) => updatedFields.includes(field);
  const displayName = oneLine(contact.displayName);

  if (!passed('displayName')) {
    const names = ['firstName', 'lastName'].filter(passed);
    // A reply without the name can't say what it is now, and a blank one was
    // blank before, unless both names were cleared.
    if (names.length === 0 || contact.displayName === undefined) return '';
    if (!displayName && names.length < 2) return '';
    return `**Display name**: now ${inlineText(displayName) || 'blank'}. Outlook rebuilds it from the first and last name when either of them changes; to keep a different one, pass \`displayName\` in the same call.\n\n`;
  }

  const whole = wordsOf(displayName);
  const stale = [
    ['firstName', 'first name', oneLine(contact.givenName)],
    ['lastName', 'last name', oneLine(contact.surname)],
  ].filter(
    ([field, , name]) =>
      name && !passed(field) && !whole.includes(wordsOf(name))
  );
  if (stale.length === 0) return '';
  const names = stale.map(
    ([, label, name]) => `the ${label} is still ${inlineText(name)}`
  );
  const fields = stale.map(([field]) => `\`${field}\``);
  return `**Names**: ${names.join(' and ')}; pass ${fields.join(' and ')} to change ${stale.length === 1 ? 'it' : 'them'}.\n\n`;
}

module.exports = { displayNameToKeep, namesNote, namesToRead };

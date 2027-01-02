/**
 * What is asked of Graph for a contact, and how it is shown (#538). One table
 * holds both, so a field can't be read and then left out without a word.
 */
const { characterCount, clipText } = require('../utils/clip-text');
const {
  DEFAULT_LIMITS,
  formatNumber,
  formatDate,
  codeBlock,
  inlineText,
  oneLine,
} = require('../utils/response-formatter');

/** Where the notes stop, except in action=get: a list can hold 100 contacts. */
const SHORT_NOTES = 200;

const isText = (value) => Boolean(value);
const list = (values) =>
  (values || []).map(inlineText).filter(isText).join(', ');

/** A line for one field: a text, or a list of them. */
const line = (label, field, format = inlineText) => ({
  fields: [field],
  show: (contact) => {
    const value = contact[field];
    const text = Array.isArray(value) ? list(value) : value && format(value);
    return text && `**${label}**: ${text}`;
  },
});

/**
 * A birthday is a day, but Graph gives it a time: 11:59 UTC, whatever was sent
 * (measured on a personal account).
 */
const BIRTHDAY = {
  fields: ['birthday'],
  show: ({ birthday }) => {
    const [day] = oneLine(birthday).split('T');
    return day && `**Birthday**: ${day}`;
  },
};

/** A line for a postal address, with whatever parts it has. */
const address = (label, field) => ({
  fields: [field],
  show: (contact) => {
    const parts = contact[field] || {};
    const text = list([
      ...String(parts.street ?? '').split(/[\r\n]+/),
      parts.city,
      parts.state,
      parts.postalCode,
      parts.countryOrRegion,
    ]);
    return text && `**${label}**: ${text}`;
  },
});

/**
 * One entry in full: its address, and its name unless that only repeats the
 * address or the contact's name. Graph gives an entry without a name its
 * address as the name, and Outlook writes "Name (address)".
 */
function emailEntry(entry, contact) {
  const name = oneLine(entry?.name);
  const shown = oneLine(entry?.address);
  if (!shown) return name && `"${inlineText(name)}" (a name with no address)`;
  const repeats = [shown, oneLine(contact.displayName)].some(
    (known) => name === known || name === `${known} (${shown})`
  );
  return inlineText(name && !repeats ? `${shown} ("${name}")` : shown);
}

const EMAILS = {
  fields: ['emailAddresses'],
  show: (contact, verbosity) => {
    const entries = contact.emailAddresses || [];
    const text =
      verbosity === 'full'
        ? entries
            .map((entry) => emailEntry(entry, contact))
            .filter(isText)
            .join(', ')
        : list(entries.map((entry) => entry?.address));
    return text && `**Email**: ${text}`;
  },
};

const PHONES = {
  fields: ['mobilePhone', 'businessPhones', 'homePhones'],
  show: (contact) => {
    const kinds = [
      ['Mobile', list([contact.mobilePhone])],
      ['Work', list(contact.businessPhones)],
      ['Home', list(contact.homePhones)],
    ].filter(([, numbers]) => numbers);
    return (
      kinds.length > 0 &&
      `**Phone**: ${kinds.map(([kind, numbers]) => `${kind}: ${numbers}`).join(' | ')}`
    );
  },
};

const JOB = [line('Job Title', 'jobTitle'), line('Company', 'companyName')];

/**
 * Everything a person can fill in on a contact (Graph v1.0), but the notes.
 * Not here: `changeKey` and `parentFolderId`, which say nothing about the
 * person, and `primaryEmailAddress` and its two siblings, which repeat
 * `emailAddresses`.
 */
const LINES = {
  minimal: [EMAILS],
  standard: [EMAILS, PHONES, ...JOB],
  full: [
    line('Title', 'title'),
    line('First Name', 'givenName'),
    line('Middle Name', 'middleName'),
    line('Last Name', 'surname'),
    line('Suffix', 'generation'),
    line('Nickname', 'nickName'),
    line('Initials', 'initials'),
    line('Filed As', 'fileAs'),
    line('First Name (phonetic)', 'yomiGivenName'),
    line('Last Name (phonetic)', 'yomiSurname'),
    EMAILS,
    line('Instant Messaging', 'imAddresses'),
    PHONES,
    ...JOB,
    line('Company (phonetic)', 'yomiCompanyName'),
    line('Department', 'department'),
    line('Office', 'officeLocation'),
    line('Profession', 'profession'),
    line('Manager', 'manager'),
    line('Assistant', 'assistantName'),
    line('Web Page', 'businessHomePage'),
    address('Business Address', 'businessAddress'),
    address('Home Address', 'homeAddress'),
    address('Other Address', 'otherAddress'),
    BIRTHDAY,
    line('Spouse or Partner', 'spouseName'),
    line('Children', 'children'),
    line('Categories', 'categories'),
    line('Created', 'createdDateTime', formatDate),
    line('Modified', 'lastModifiedDateTime', formatDate),
  ],
};

/** The lines for `verbosity`; an unknown one counts as standard. */
const linesFor = (verbosity) => LINES[verbosity] || LINES.standard;

/**
 * The `$select` for a contact shown at `verbosity`.
 * @param {string} verbosity
 * @returns {string}
 */
function contactFields(verbosity) {
  return [
    'id',
    'displayName',
    ...linesFor(verbosity).flatMap(({ fields }) => fields),
    ...(verbosity === 'full' ? ['personalNotes'] : []),
  ].join(',');
}

/**
 * The part of the notes action=get shows, and both lengths in whole
 * characters, for the text around it.
 */
function notesInGet(notes) {
  const shown = clipText(notes, { units: DEFAULT_LIMITS.maxFullBodyChars });
  return {
    shown,
    first: formatNumber(characterCount(shown)),
    all: formatNumber(characterCount(notes)),
  };
}

/** The start of the notes on one line, what that leaves out, and where it is. */
function shortNotes(notes) {
  const { first, all } = notesInGet(notes);
  if (!notes.trim()) {
    return `**Notes**: only spaces or line breaks (${all} characters)`;
  }
  const start = oneLine(clipText(notes, { units: SHORT_NOTES }));
  if (start === notes) return `**Notes**: ${inlineText(start)}`;
  const cut = notes.length > SHORT_NOTES;
  const how = cut ? 'shortened' : 'spaces or line breaks left out';
  const where = notesCut({ personalNotes: notes })
    ? `the first ${first} of ${all} characters, and Outlook the rest`
    : `all ${all} characters`;
  return `**Notes**: ${inlineText(start)}${cut ? '...' : ''} (${how}; action=\`get\` shows ${where})`;
}

/** The notes exactly as stored, up to the limit for one body in the chat. */
function wholeNotes(notes) {
  const { shown, first, all } = notesInGet(notes);
  const cut = notesCut({ personalNotes: notes })
    ? `\n_Notes cut at ${first} of ${all} characters. Only Outlook shows the rest: open the contact there. An update with \`notes\` replaces all of them, so sending this part back would lose the rest._`
    : '';
  return `**Notes**:\n${codeBlock(shown)}${cut}`;
}

/**
 * Whether action=get leaves out part of the contact's notes.
 * @param {object} contact - From Graph
 * @returns {boolean}
 */
function notesCut({ personalNotes }) {
  return (personalNotes || '').length > DEFAULT_LIMITS.maxFullBodyChars;
}

/**
 * Format contact for display
 * @param {object} contact - Contact object from Graph API
 * @param {string} [verbosity] - Output verbosity level
 * @param {{allNotes?: boolean}} [options] - allNotes: the notes as stored, not
 *   only their start on one line
 * @returns {string} - Formatted contact string
 */
function formatContact(
  contact,
  verbosity = 'standard',
  { allNotes = false } = {}
) {
  const notes = verbosity === 'full' && (contact.personalNotes || '');
  return [
    `### ${inlineText(contact.displayName) || '(No name)'}`,
    ...linesFor(verbosity).map(({ show }) => show(contact, verbosity)),
    notes && (allNotes ? wholeNotes : shortNotes)(notes),
    `*ID: \`${contact.id}\`*`,
  ]
    .filter(isText)
    .concat('')
    .join('\n');
}

module.exports = { contactFields, formatContact, notesCut };

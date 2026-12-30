/**
 * What a rule holds, in words (#534). The detailed list, both dry runs and
 * the replies after a write all use this, so none can leave out a setting
 * another shows. A rule made in Outlook can hold settings this server can't
 * write, forwarding and permanent delete among them; one with no words here
 * is named, never left out.
 */
const { oneLine } = require('../utils/response-formatter');

// Line breaks, other control and invisible characters, and any space but the
// plain one. Joiners stay: emoji and some scripts are written with them.
const HIDDEN = /[\p{Cc}\p{Zl}\p{Zp}]|(?! )\p{Zs}|(?![\u200c\u200d])\p{Cf}/gu;

/**
 * Text in double quotes and on one line, with nothing lost: what can't be
 * seen is escaped as in a JSON string. Two rules can be named the same but
 * for a line break or a space, and `ruleName` matches exactly.
 * @param {string} text
 * @returns {string}
 */
function quoted(text) {
  return JSON.stringify(String(text ?? '')).replace(HIDDEN, (char) =>
    Array.from(
      { length: char.length },
      (_, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, '0')}`
    ).join('')
  );
}

/**
 * Text as it is, or `quoted` when it holds something a plain line would hide:
 * outer or double spaces, a control character, or quotes of its own in front.
 * @param {string} text
 * @returns {string}
 */
function exact(text) {
  const plain = String(text ?? '');
  const hides =
    plain !== plain.trim() ||
    plain.includes('  ') ||
    plain.startsWith('"') ||
    plain.search(HIDDEN) !== -1;
  return hides ? quoted(plain) : plain;
}

/** One name in a list that commas separate. */
const listed = (name) => (name.includes(',') ? quoted(name) : exact(name));

const isTextList = (value) =>
  Array.isArray(value) && value.every((v) => typeof v === 'string');

/** A recipient's address, with its name when it isn't an email address. */
function person(recipient) {
  const { address, name } = recipient?.emailAddress || {};
  if (!address) return exact(name) || '(no address)';
  const named = name && !address.includes('@') ? ` (${name})` : '';
  return exact(address + named);
}

/**
 * How each kind of value reads after its label; null when the value isn't of
 * that kind, so the setting is named instead of described wrongly.
 */
const KINDS = {
  flag: (label, value) => (value === true ? label : null),
  value: (label, value) =>
    typeof value === 'string' ? `${label}: ${oneLine(value)}` : null,
  texts: (label, value) =>
    isTextList(value) ? `${label}: ${value.map(quoted).join(', ')}` : null,
  names: (label, value) =>
    isTextList(value) ? `${label}: ${value.map(listed).join(', ')}` : null,
  people: (label, value) =>
    Array.isArray(value) ? `${label}: ${value.map(person).join(', ')}` : null,
  folder: (label, value, folderNames) => {
    if (typeof value !== 'string') return null;
    const id = `ID ${oneLine(value)}`;
    const name = exact(folderNames[value]);
    return `${label}: ${name ? `${name} (${id})` : id}`;
  },
  // In kilobytes, by Microsoft's messageRulePredicates page.
  size: (label, { minimumSize: min, maximumSize: max }) => {
    if (typeof max !== 'number') return null;
    return `${label}: ${Number(min) || 0}–${max} KB`;
  },
};

/** Every messageRulePredicates property: conditions and exceptions alike. */
const PREDICATES = {
  fromAddresses: ['people', 'From'],
  sentToAddresses: ['people', 'Sent to'],
  subjectContains: ['texts', 'Subject contains (any)'],
  bodyContains: ['texts', 'Body contains (any)'],
  bodyOrSubjectContains: ['texts', 'Body/subject contains (any)'],
  senderContains: ['texts', 'Sender contains (any)'],
  recipientContains: ['texts', 'Recipient contains (any)'],
  headerContains: ['texts', 'Header contains (any)'],
  hasAttachments: ['flag', 'Has attachment'],
  sentToMe: ['flag', 'Sent to me'],
  sentOnlyToMe: ['flag', 'Sent only to me'],
  sentCcMe: ['flag', 'I am in CC'],
  sentToOrCcMe: ['flag', 'Sent to me or CC'],
  notSentToMe: ['flag', 'Not sent to me'],
  isApprovalRequest: ['flag', 'Is approval request'],
  isAutomaticForward: ['flag', 'Is automatic forward'],
  isAutomaticReply: ['flag', 'Is automatic reply'],
  isEncrypted: ['flag', 'Is encrypted'],
  isMeetingRequest: ['flag', 'Is meeting request'],
  isMeetingResponse: ['flag', 'Is meeting response'],
  isNonDeliveryReport: ['flag', 'Is non-delivery report'],
  isPermissionControlled: ['flag', 'Is permission-controlled'],
  isReadReceipt: ['flag', 'Is read receipt'],
  isSigned: ['flag', 'Is signed'],
  isVoicemail: ['flag', 'Is voicemail'],
  importance: ['value', 'Importance'],
  sensitivity: ['value', 'Sensitivity'],
  messageActionFlag: ['value', 'Flagged for'],
  categories: ['names', 'Categories'],
  withinSizeRange: ['size', 'Size'],
};

/** Every messageRuleActions property; those that can't be undone come first. */
const ACTIONS = {
  forwardTo: ['people', 'Forward to'],
  forwardAsAttachmentTo: ['people', 'Forward as attachment to'],
  redirectTo: ['people', 'Redirect to'],
  permanentDelete: ['flag', 'Permanently delete'],
  delete: ['flag', 'Delete (move to Deleted Items)'],
  moveToFolder: ['folder', 'Move to folder'],
  copyToFolder: ['folder', 'Copy to folder'],
  markAsRead: ['flag', 'Mark as read'],
  markImportance: ['value', 'Mark importance'],
  assignCategories: ['names', 'Assign categories'],
  stopProcessingRules: ['flag', 'Stop processing rules'],
};

const SECTIONS = {
  conditions: PREDICATES,
  actions: ACTIONS,
  exceptions: PREDICATES,
};

/**
 * The arguments that set each section (rules/rule-builder.js), with Graph's
 * name for what they write, then any other setting `false` or a blank there
 * must mean too: "don't delete" covers a permanent delete set in Outlook.
 */
const PARAMS = {
  conditions: {
    fromAddresses: ['fromAddresses'],
    sentToAddresses: ['sentToAddresses'],
    containsSubject: ['subjectContains'],
    bodyContains: ['bodyContains'],
    bodyOrSubjectContains: ['bodyOrSubjectContains'],
    senderContains: ['senderContains'],
    recipientContains: ['recipientContains'],
    hasAttachments: ['hasAttachments'],
    sentToMe: ['sentToMe'],
    sentOnlyToMe: ['sentOnlyToMe'],
    sentCcMe: ['sentCcMe'],
    isAutomaticReply: ['isAutomaticReply'],
    importance: ['importance'],
    sensitivity: ['sensitivity'],
  },
  actions: {
    moveToFolder: ['moveToFolder'],
    copyToFolder: ['copyToFolder'],
    markAsRead: ['markAsRead'],
    markImportance: ['markImportance'],
    forwardTo: ['forwardTo', 'forwardAsAttachmentTo'],
    redirectTo: ['redirectTo'],
    assignCategories: ['assignCategories'],
    stopProcessingRules: ['stopProcessingRules'],
    deleteMessage: ['delete', 'permanentDelete'],
  },
  exceptions: {
    exceptFromAddresses: ['fromAddresses'],
    exceptSubjectContains: ['subjectContains'],
    exceptSenderContains: ['senderContains'],
    exceptBodyContains: ['bodyContains'],
    exceptHasAttachments: ['hasAttachments'],
  },
};

/** The argument that writes a setting, or undefined when none does. */
const paramFor = (section, key) =>
  Object.keys(PARAMS[section]).find((p) => PARAMS[section][p][0] === key);

/** Actions a preview warns of on a line of their own. */
const WARNED = {
  forwardTo: 'sends matching mail on',
  forwardAsAttachmentTo: 'sends matching mail on',
  redirectTo: 'sends matching mail on',
  permanentDelete: "deletes matching mail for good, and it can't be recovered",
};

/** Whether a property asks for anything: false, null and empty ones don't. */
function isSet(value) {
  if (value === undefined || value === null || value === false) return false;
  if (typeof value === 'object') return Object.values(value).some(isSet);
  return value !== '';
}

/**
 * The settings of one section, in words where there are any.
 * @param {object} rule - Graph messageRule
 * @param {'conditions'|'actions'|'exceptions'} section
 * @param {Object<string, string>} folderNames - Names known, by folder ID
 * @returns {Array<{key: string, text: string|null}>}
 */
function settingsOf(rule, section, folderNames = {}) {
  const table = SECTIONS[section];
  const held = rule[section] || {};
  const order = Object.keys(table);
  const extra = Object.keys(held).filter(
    (key) => !Object.hasOwn(table, key) && !key.includes('@odata')
  );
  return [...order, ...extra]
    .filter((key) => Object.hasOwn(held, key) && isSet(held[key]))
    .map((key) => {
      const [kind, label] = Object.hasOwn(table, key) ? table[key] : [];
      return {
        key,
        text: kind ? KINDS[kind](label, held[key], folderNames) : null,
      };
    });
}

/** Settings on one line, those without words named at the end. */
function joinSettings(settings) {
  const unknown = settings.filter(({ text }) => !text).map(({ key }) => key);
  const parts = settings.map(({ text }) => text).filter(Boolean);
  if (unknown.length > 0) {
    parts.push(
      `Also set, not described here: ${unknown.map(exact).join(', ')}`
    );
  }
  return parts.join('; ');
}

/** "Conditions: …", "Actions: …" and "Exceptions: …", for those it has. */
function sectionLines(rule, folderNames) {
  return Object.keys(SECTIONS)
    .map((section) => {
      const text = joinSettings(settingsOf(rule, section, folderNames));
      const label = section[0].toUpperCase() + section.slice(1);
      return text && `${label}: ${text}`;
    })
    .filter(Boolean);
}

/** " (Disabled)", " (Read-only)", " (Error)", for a rule in a list. */
function stateTags(rule) {
  return [
    !rule.isEnabled && 'Disabled',
    rule.isReadOnly === true && 'Read-only',
    rule.hasError === true && 'Error',
  ]
    .filter(Boolean)
    .map((tag) => ` (${tag})`)
    .join('');
}

/** Whether the rule is on, and what keeps it from working or changing. */
function stateLines(rule) {
  return [
    `Enabled: ${rule.isEnabled !== false}`,
    rule.isReadOnly === true &&
      "Read-only: yes, so Microsoft Graph can't change or delete it",
    rule.hasError === true &&
      'Error: yes, Outlook reports a problem with it, so it may not run',
  ].filter(Boolean);
}

/** A whole rule for a preview, as it is or would be. */
function describeRule(rule, folderNames) {
  return [
    `Name: ${exact(rule.displayName)}`,
    ...stateLines(rule),
    ...(rule.sequence ? [`Sequence: ${rule.sequence}`] : []),
    ...sectionLines(rule, folderNames),
  ].join('\n');
}

/**
 * One line for each action that sends mail on or deletes it for good.
 * @param {object} rule - The rule as it would be
 * @param {object} [before] - The rule it changes, when there is one
 * @returns {string[]}
 */
function warningLines(rule, before = {}) {
  const had = settingsOf(before, 'actions').map(({ text }) => text);
  const when = rule.isEnabled === false ? 'when it is enabled, ' : '';
  return settingsOf(rule, 'actions')
    .filter(({ key }) => Object.hasOwn(WARNED, key))
    .map(({ key, text }) => {
      const kept = text && had.includes(text);
      return `WARNING: ${when}this rule ${WARNED[key]}: ${text || key}${kept ? ' (already in the rule, and kept)' : ''}`;
    });
}

/**
 * What a change takes out of a rule, one line per section. A setting that
 * stays with another value isn't listed.
 * @returns {string[]}
 */
function removedLines(before, after, folderNames) {
  return Object.keys(SECTIONS).flatMap((section) => {
    const left = settingsOf(after, section).map(({ key }) => key);
    const gone = settingsOf(before, section, folderNames)
      .filter(({ key }) => !left.includes(key))
      .map(({ key, text }) => {
        const back = paramFor(section, key);
        return `${text || key}${back ? '' : " (this tool can't add it back)"}`;
      });
    return gone.length
      ? [`Removed from the rule's ${section}: ${gone.join('; ')}`]
      : [];
  });
}

/**
 * A rule after a write, as Graph returned it: Exchange can add an action by
 * itself. Graph leaves empty sections out, and every rule has an action, so a
 * reply with actions is the whole rule; without them, `sent` stands in.
 * @param {object|null} reply - Graph's reply to the write
 * @param {object} sent - The rule as the write should leave it
 * @returns {{rule: object, returned: boolean}}
 */
function ruleAfterWrite(reply, sent) {
  const returned = Boolean(reply?.actions);
  return { rule: returned ? reply : sent, returned };
}

/** The rule after a write, for its reply. The sequence is reported apart. */
function describeWritten({ rule, returned }, folderNames) {
  const heading = returned
    ? 'The rule now:'
    : "The rule as sent (Microsoft Graph's reply didn't show it):";
  return [
    heading,
    ...stateLines(rule),
    ...sectionLines(rule, folderNames),
  ].join('\n');
}

module.exports = {
  PARAMS,
  describeRule,
  describeWritten,
  exact,
  paramFor,
  person,
  quoted,
  removedLines,
  ruleAfterWrite,
  sectionLines,
  settingsOf,
  stateTags,
  warningLines,
};

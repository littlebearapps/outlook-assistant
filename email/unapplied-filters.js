/**
 * What `search-emails` says about filters a mode doesn't apply. A lookup by
 * `conversationId` or `internetMessageId` and a delta sync return what they
 * find whatever else the call gives, and unfiltered mail must not read as the
 * filtered answer.
 */
const { isGiven, joinNames } = require('../utils/action-fields');

/** The modes, in the order `search-emails` picks one, and what each does. */
const MODES = {
  deltaMode: 'reads the changes in one folder, without search filters',
  internetMessageId:
    'looks up one message across all folders, without search filters',
  conversationId:
    'reads one conversation across all folders, without search filters',
};

/** Narrow a search or a grouped listing, and nothing else. */
const FILTERS = [
  ...['query', 'searchExpression', 'kqlQuery', 'from', 'to', 'subject'],
  ...['hasAttachments', 'unreadOnly', 'receivedAfter', 'receivedBefore'],
];

/**
 * Which given arguments a mode ignores. `folder` counts for the two lookups,
 * which read every folder, unless it is the default or `searchAllFolders` is
 * set; a delta token names its own, as `deltaToken` says.
 */
function unappliedIn(mode, args) {
  const names = [...FILTERS];
  if (mode === 'deltaMode') {
    names.push('searchAllFolders');
  } else if (
    !args.searchAllFolders &&
    String(args.folder).trim().toLowerCase() !== 'inbox'
  ) {
    names.push('folder');
  }
  const modes = Object.keys(MODES);
  names.push(...modes.slice(modes.indexOf(mode) + 1), 'groupByConversation');
  return names.filter((name) => isGiven(args[name]));
}

/**
 * One line naming the filters `mode` did not apply, or '' when none was given.
 * No advice to drop the mode: the call left may be refused (`query` with
 * `groupByConversation`), or ignore the filter too (a second lookup).
 * @param {'deltaMode'|'internetMessageId'|'conversationId'} mode
 * @param {object} args - The arguments of the `search-emails` call
 * @returns {string}
 */
function unappliedNote(mode, args) {
  const names = unappliedIn(mode, args).map((name) => `\`${name}\``);
  if (names.length === 0) return '';
  const were = names.length === 1 ? 'was' : 'were';
  return `> \`${mode}\` ${MODES[mode]}, so ${joinNames(names)} ${were} not applied.`;
}

/** Put the note above a result, unless the call failed. */
function withUnappliedNote(result, mode, args) {
  const note = unappliedNote(mode, args);
  if (note && !result.isError) {
    result.content[0].text = `${note}\n\n${result.content[0].text}`;
  }
  return result;
}

module.exports = { unappliedNote, withUnappliedNote };

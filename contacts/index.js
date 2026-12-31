/**
 * Contacts module for Outlook Assistant server
 *
 * Provides access to personal contacts and people search via Microsoft Graph API.
 */
const { callGraphAPI, callGraphAPIPaginated } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { withCount } = require('../email/count');
const { ensureAuthenticated } = require('../auth');
const { quoteSearchPhrase } = require('../utils/odata-helpers');
const { toolMetadata } = require('../utils/risk-classes');
const { toolError } = require('../utils/tool-error');
const { dryRunResult, dryRunUnsupported } = require('../utils/safety');
const { inlineText } = require('../utils/response-formatter');
const { pageSizePastLimit } = require('../utils/scan-limit');
const { log, redact } = require('../utils/logger');
const {
  failureDetails,
  failureLabel,
  graphFailureError,
  missingIdError,
  isStaleWrite,
} = require('../utils/graph-failure');

/** A 400 or 404 on a contact: the ID is stale or malformed (#408). */
const CONTACT_ID_NEXT_STEP =
  'Take a current contact ID from manage-contact action=list or action=search, then retry.';
const CONTACT_ID_STEPS = {
  400: CONTACT_ID_NEXT_STEP,
  404: CONTACT_ID_NEXT_STEP,
};
/** For an update with no clear answer: Graph can save it, then fail (#533). */
const MAYBE_UPDATED_NEXT_STEP =
  'The contact may have been changed: a timeout or server error can come after Microsoft Graph saved the change. Look at the contact with manage-contact action=get first, and repeat the update only if the change is missing.';
const {
  LIST_FOLDERS_HINT,
  folderIdProblem,
  badFolderIdError,
  resolveContactFolderName,
  listContactFolders,
} = require('./folders');
const { displayNameToKeep, namesNote, namesToRead } = require('./names');
const { contactFields, formatContact, notesCut } = require('./format');
const {
  replaceFirstAddress,
  replaceAllAddresses,
} = require('./email-addresses');

/** The highest `count` (page size) of a listing. */
const MAX_LIST_COUNT = 100;

/**
 * List contacts handler
 */
function handleListContacts(args) {
  return withCount(listContacts, args, ['count'], {
    max: MAX_LIST_COUNT,
    whole: true,
  });
}

/** List contacts, with a `count` already checked. */
async function listContacts(args) {
  const count = args.count ?? 50;
  const verbosity = args.outputVerbosity || 'standard';
  // null = default contacts folder; an empty string means not given. An
  // empty or blank folderName is refused (resolveContactFolderName).
  let folder = args.folder || null;
  const folderName = args.folderName ?? undefined;

  const skip = args.skip ?? 0;
  if (!Number.isSafeInteger(skip) || skip < 0) {
    return toolError(
      `\`skip\` must be a whole number from 0 to ${Number.MAX_SAFE_INTEGER} (got ${args.skip}).`,
      {
        nextStep:
          'Pass 0 or a whole number from the previous page response, or leave `skip` out.',
      }
    );
  }

  // One way to pick the folder (#250)
  if (folder !== null && folderName !== undefined) {
    return toolError(
      'Pass `folder` (a contact folder ID) or `folderName`, not both.',
      {
        nextStep:
          'Keep `folder` if you have the ID from action=`list-folders`; otherwise keep `folderName`.',
      }
    );
  }
  if (folder !== null) {
    // The ID goes into the path as one segment (#250)
    const problem = folderIdProblem(folder);
    if (problem) return badFolderIdError(problem);
  }

  try {
    const accessToken = await ensureAuthenticated();

    let folderLabel = null;
    let folderNote = null;
    if (folderName !== undefined) {
      const resolved = await resolveContactFolderName(accessToken, folderName);
      if (resolved.error) return resolved.error;
      if (resolved.folder) {
        folder = resolved.folder.id;
        folderLabel = resolved.folder.path;
      }
      folderNote = resolved.note;
    }

    const fields = contactFields(verbosity);
    const endpoint = folder
      ? `me/contactFolders/${idSegment(folder)}/contacts`
      : 'me/contacts';

    const queryParams = {
      $select: fields,
      $top: count,
      $orderby: 'displayName',
      $count: 'true', // Surface true total so callers know if more pages exist
    };
    if (skip > 0) queryParams.$skip = skip;

    let response;
    try {
      response = await callGraphAPI(
        accessToken,
        'GET',
        endpoint,
        null,
        queryParams
      );
    } catch (error) {
      // A 400/404 on a folder's contacts means the folder ID is wrong: the
      // original #250 failure was a display name passed as `folder`.
      const { status } = failureDetails(error);
      if (folder && (status === 400 || status === 404)) {
        log.debug(`Contact folder not found: ${redact(error.message)}`);
        return toolError(
          folderLabel
            ? `No contact folder with that ID: "${folderLabel}" was found by name, but Graph couldn't open it (${failureLabel(error)}). It may have just been moved or deleted.`
            : `No contact folder with that ID (${failureLabel(error)}).`,
          {
            nextStep: `${LIST_FOLDERS_HINT} Pass an ID from there as \`folder\`, or a folder's name as \`folderName\`.`,
          }
        );
      }
      throw error;
    }
    const contacts = response.value || [];
    // Past the end of the list Graph answers `@odata.count` with `$skip`
    // itself, not the real total (live F2), so an empty page at an offset
    // states no total.
    const pastTheEnd = contacts.length === 0 && skip > 0;
    const totalAvailable = pastTheEnd ? undefined : response['@odata.count'];
    // The total settles it. Without one, a next-page link only means there
    // may be more: Graph sends it from any full page, even the last (#486).
    const reached = skip + contacts.length;
    const totalKnown =
      typeof totalAvailable === 'number' && totalAvailable >= reached;
    const hasMore = totalKnown
      ? reached < totalAvailable
      : Boolean(response['@odata.nextLink']);

    // A folder ID alone means nothing to the user: name it (#412).
    if (folder && !folderLabel) {
      folderLabel = await contactFolderDisplayName(accessToken, folder);
    }

    const output = [];
    output.push(`# Contacts\n`);
    if (folderLabel) output.push(`**Folder**: ${folderLabel}`);
    if (folderNote) output.push(`**Note**: ${folderNote}`);
    if (typeof totalAvailable === 'number') {
      output.push(
        `**Showing**: ${contacts.length} of ${totalAvailable}${skip > 0 ? ` (offset ${skip})` : ''}`
      );
    } else {
      output.push(
        `**Showing**: ${contacts.length}${skip > 0 ? ` (offset ${skip})` : ''}`
      );
    }
    // F-22: surface pagination cue when more results exist so callers
    // know to ask for the next page instead of assuming "Total: 50"
    // is the entire address book.
    if (hasMore) {
      const raise =
        count < MAX_LIST_COUNT
          ? ` (or \`count\` to raise the page size up to ${MAX_LIST_COUNT})`
          : '';
      output.push(
        `**${totalKnown ? 'More available' : 'There may be more'}**: pass \`skip: ${reached}\` to fetch the next page${raise}.`
      );
    }
    if (contacts.length === 0) {
      output.push(emptyListNote({ folder, folderLabel, skip }));
    }
    output.push('');

    contacts.forEach((contact) => {
      output.push(formatContact(contact, verbosity));
    });

    return {
      content: [{ type: 'text', text: output.join('\n') }],
      _meta: {
        count: contacts.length,
        ...(typeof totalAvailable === 'number' && {
          totalAvailable,
        }),
        hasMore,
      },
    };
  } catch (error) {
    // Status and code only, with the shared next steps (#412); the Graph
    // body goes to the debug log.
    return graphFailureError(error, 'Error listing contacts', {
      refused: 'contact listing',
    });
  }
}

/**
 * A contact folder's display name, or null when it can't be read. One small
 * GET; a failure only leaves the name out, never fails the listing (#412).
 * @param {string} accessToken
 * @param {string} folderId - Already checked by `folderIdProblem`
 * @returns {Promise<string|null>}
 */
async function contactFolderDisplayName(accessToken, folderId) {
  try {
    const found = await callGraphAPI(
      accessToken,
      'GET',
      `me/contactFolders/${idSegment(folderId)}`,
      null,
      { $select: 'displayName' }
    );
    const name = found?.displayName;
    return typeof name === 'string' && name.trim() ? name : null;
  } catch (error) {
    log.debug(`Contact folder name lookup failed: ${redact(error?.message)}`);
    return null;
  }
}

/**
 * What an empty contact page means, in words (#412): a page past the end,
 * or a folder (named where known) with no contacts. No total for a page
 * past the end: Graph's count there is the offset, not the total.
 */
function emptyListNote({ folder, folderLabel, skip }) {
  if (skip > 0) {
    return `No contacts at offset ${skip} (past the end of the list).`;
  }
  if (folderLabel) return `No contacts in the folder "${folderLabel}".`;
  if (folder) return `No contacts in the folder with ID \`${folder}\`.`;
  return 'No contacts in the default Contacts folder.';
}

/**
 * List contact folders handler (#250)
 */
async function handleListContactFolders() {
  try {
    const accessToken = await ensureAuthenticated();
    return await listContactFolders(accessToken);
  } catch (error) {
    return graphFailureError(error, 'Error listing contact folders', {
      refused: 'contact folder listing',
    });
  }
}

/** The highest `count` of a search. */
const MAX_SEARCH_COUNT = 50;

/** Most contacts a local search reads (`scanContacts`). */
const CONTACT_SCAN_LIMIT = 2000;

/** One whole email address; "@acme.com" or "ann@" is only part of one. */
const FULL_ADDRESS = /^[^\s@]+@[^\s@]+$/;

/**
 * What to search for: the address in a pasted `Ann <ann@example.com>`, which
 * matches neither the name nor the address as a whole, else the query as
 * given.
 */
function searchText(query) {
  const text = String(query || '').trim();
  const bracketed = [...text.matchAll(/<([^<>]*)>/g)];
  const address = bracketed.length === 1 ? bracketed[0][1].trim() : '';
  return FULL_ADDRESS.test(address) ? address : text;
}

/** Whether one of the contact's addresses passes `test` (trimmed, lower case). */
function someAddress(contact, test) {
  return (contact.emailAddresses || []).some(
    (e) =>
      typeof e?.address === 'string' && test(e.address.trim().toLowerCase())
  );
}

/**
 * The Graph `$filter` that answers this query, or null when none can. Graph
 * filters contact addresses only by `any` and `eq`, so part of an address
 * can't be filtered. `$orderby` can't be combined with `$filter` here.
 */
function searchFilter(query) {
  const quoted = query.replace(/'/g, "''");
  if (FULL_ADDRESS.test(query)) {
    return `emailAddresses/any(a:a/address eq '${quoted}')`;
  }
  return query.includes('@') ? null : `contains(displayName,'${quoted}')`;
}

/**
 * Whether Graph refused the filtered request as sent, so matching locally is
 * the answer (#445). Any 400 or 501 counts, because the codes differ between
 * accounts: if the filter wasn't the reason, the scan (the same request
 * without it) fails the same way and that is reported. Everything else
 * (sign-in, permission, throttling, an outage) is a failure to report.
 */
function isFilterRefusal(error) {
  const { status } = failureDetails(error);
  return status === 400 || status === 501;
}

/**
 * Search with Graph's filter.
 * @returns {Promise<{matches: object[], hasMore: boolean, moreSeen: boolean}|null>}
 *   moreSeen: a match past `count` was read, not only a next-page link, which
 *   Graph also sends when nothing is left (#486). null when
 *   Graph can't or won't filter for this query, or found nothing: the name
 *   filter doesn't look at addresses, and the address filter isn't reliable
 *   on personal accounts, so neither can say a contact doesn't exist
 */
async function filterContacts(accessToken, query, fields, count) {
  const filter = searchFilter(query);
  if (!filter) return null;
  let response;
  try {
    response = await callGraphAPI(accessToken, 'GET', 'me/contacts', null, {
      $select: fields,
      $filter: filter,
      $top: count + 1, // one extra shows whether there are more
    });
  } catch (error) {
    if (!isFilterRefusal(error)) throw error;
    log.debug(
      `Contact $filter refused (${failureLabel(error)}), matching locally`
    );
    return null;
  }
  let found = response?.value || [];
  if (FULL_ADDRESS.test(query)) {
    const q = query.toLowerCase();
    found = found.filter((c) => someAddress(c, (address) => address === q));
  }
  if (found.length === 0) return null;
  const moreSeen = found.length > count;
  return {
    matches: found.slice(0, count),
    hasMore: moreSeen || Boolean(response['@odata.nextLink']),
    moreSeen,
  };
}

/**
 * Match contacts by name or address locally, in name order, reading every
 * page up to CONTACT_SCAN_LIMIT (#445). A page that fails throws: what was
 * read before it can't say whether the contact exists. One contact more than
 * the limit is asked for, and dropped: it is what proves some went unchecked
 * (#486). For a whole address, contacts that have exactly it come first (#582).
 * @returns {Promise<{matches: object[], scanned: number, truncated: boolean, partial: number}>}
 *   partial: matches that only contain the address searched for, in a longer
 *   address or in the name; 0 when the query isn't a whole address
 */
async function scanContacts(accessToken, query, fields) {
  const response = await callGraphAPIPaginated(
    accessToken,
    'GET',
    'me/contacts',
    {
      $select: fields,
      $top: pageSizePastLimit(CONTACT_SCAN_LIMIT, 100),
      $orderby: 'displayName',
    },
    CONTACT_SCAN_LIMIT + 1
  );
  const value = response.value.slice(0, CONTACT_SCAN_LIMIT);
  const truncated =
    response.hasMore || response.value.length > CONTACT_SCAN_LIMIT;
  const q = query.toLowerCase();
  const matches = value.filter(
    (c) =>
      c.displayName?.toLowerCase().includes(q) ||
      someAddress(c, (address) => address.includes(q))
  );
  const found = { matches, scanned: value.length, truncated, partial: 0 };
  if (!FULL_ADDRESS.test(query)) return found;
  const isExact = (c) => someAddress(c, (address) => address === q);
  const partial = matches.filter((c) => !isExact(c));
  return {
    ...found,
    matches: [...matches.filter(isExact), ...partial],
    partial: partial.length,
  };
}

/** The "Found" lines of a filtered search, which found something. */
function describeFiltered({ matches, hasMore, moreSeen }, query, count) {
  const shown = matches.length;
  const advice =
    count < MAX_SEARCH_COUNT
      ? `Raise \`count\` (up to ${MAX_SEARCH_COUNT}) or use`
      : 'Use';
  let foundLine = `**Found**: ${shown}`;
  if (moreSeen) {
    foundLine = `**Found**: more than ${shown} (showing the first ${shown}). ${advice} a more specific \`query\` to see the others.`;
  } else if (hasMore) {
    foundLine = `**Found**: ${shown}, and there may be more. ${advice} a more specific \`query\` to see any others.`;
  }
  const lines = [foundLine];
  if (!FULL_ADDRESS.test(query)) {
    lines.push(
      '**Note**: matched by name only. To search email addresses, pass a whole address, or part of one with its `@` (e.g. `@example.com`).'
    );
  }
  return lines;
}

/** The "Found" lines of a local scan: never "0" flat when it stopped early. */
function describeScan({ matches, scanned, truncated, partial = 0 }, shown) {
  const showing = matches.length > shown ? ` (showing the first ${shown})` : '';
  const lines = [];
  if (truncated) {
    const consequence =
      matches.length === 0
        ? 'the contact may still be in the address book'
        : 'there may be more matches';
    lines.push(
      `**Found**: ${matches.length} in the first ${scanned} contacts by name (not all were checked)${showing}`,
      `**Note**: Contacts were matched here one page at a time, because Microsoft Graph's own search didn't answer this query, and the check stopped after ${scanned}: ${consequence}. To see the rest, use action=\`list\` with \`skip: ${scanned}\`.`
    );
  } else {
    lines.push(`**Found**: ${matches.length}${showing}`);
    if (matches.length === 0) {
      lines.push(
        '**Note**: only the default Contacts folder is searched. action=`list-folders` shows any others, and action=`list` with `folder` lists one.'
      );
    }
  }
  // About all that was found, so it holds however few are shown.
  const exact = matches.length - partial;
  if (partial > 0) {
    lines.push(
      exact === 0
        ? '**Note**: none of the contacts checked has exactly this address. What was found only contains it, in a longer address or in the name.'
        : `**Note**: ${exact} of the ${matches.length} found ${exact === 1 ? 'has' : 'have'} exactly this address, listed first. The rest only contain it, in a longer address or in the name.`
    );
  }
  return lines;
}

/**
 * Search contacts handler
 */
function handleSearchContacts(args) {
  return withCount(searchContacts, args, ['count'], {
    max: MAX_SEARCH_COUNT,
    whole: true,
  });
}

/**
 * Search contacts, with a `count` already checked: Graph's filter first, then
 * every contact locally when that can't answer.
 */
async function searchContacts(args) {
  const query = searchText(args.query);
  const count = args.count ?? 25;
  const verbosity = args.outputVerbosity || 'standard';

  if (!query) {
    return toolError('Search query is required.', {
      nextStep: 'Pass a name or email address as `query`.',
    });
  }

  try {
    const accessToken = await ensureAuthenticated();

    const fields = contactFields(verbosity);
    const filtered = await filterContacts(accessToken, query, fields, count);
    const scan = filtered
      ? null
      : await scanContacts(accessToken, query, fields);
    const contacts = (filtered || scan).matches.slice(0, count);

    const output = [];
    output.push(`# Contact Search Results\n`);
    output.push(`**Query**: "${query}"`);
    output.push(
      ...(scan
        ? describeScan(scan, contacts.length)
        : describeFiltered(filtered, query, count))
    );
    output.push('');

    contacts.forEach((contact) => {
      output.push(formatContact(contact, verbosity));
    });

    return {
      content: [{ type: 'text', text: output.join('\n') }],
      _meta: {
        query,
        count: contacts.length,
        hasMore: scan
          ? scan.truncated || scan.matches.length > contacts.length
          : filtered.hasMore,
        ...(scan && {
          scanned: scan.scanned,
          truncated: scan.truncated,
          partialAddressMatches: scan.partial,
        }),
      },
    };
  } catch (error) {
    return graphFailureError(error, 'Error searching contacts', {
      refused: 'contact search',
    });
  }
}

/**
 * Get contact handler
 */
async function handleGetContact(args) {
  const contactId = args.id;

  if (!contactId) {
    return toolError('Contact ID is required.', {
      nextStep: CONTACT_ID_NEXT_STEP,
    });
  }

  try {
    const accessToken = await ensureAuthenticated();

    const endpoint = `me/contacts/${idSegment(contactId)}`;
    const queryParams = {
      $select: contactFields('full'),
    };

    const contact = await callGraphAPI(
      accessToken,
      'GET',
      endpoint,
      null,
      queryParams
    );

    const output = formatContact(contact, 'full', { allNotes: true });

    return {
      content: [{ type: 'text', text: `# Contact Details\n\n${output}` }],
      _meta: {
        contactId: contact.id,
        ...(notesCut(contact) && { notesCut: true }),
      },
    };
  } catch (error) {
    return graphFailureError(error, 'Error getting contact', {
      refused: 'contact read',
      byStatus: CONTACT_ID_STEPS,
    });
  }
}

// Skip empty entries before choosing a display name or replacing a list (#608).
function contactAddresses({ email, emails = [] }) {
  return [email, ...emails].map((address) => address?.trim()).filter(Boolean);
}

/**
 * Create contact handler
 */
async function handleCreateContact(args) {
  const displayName = args.displayName?.trim();
  const firstName = args.firstName?.trim();
  const lastName = args.lastName?.trim();
  const { mobilePhone, companyName, jobTitle, notes } = args;
  const addresses = contactAddresses(args);

  // F-39: derive displayName from firstName/lastName if not provided.
  const resolvedDisplayName =
    displayName ||
    [firstName, lastName].filter(Boolean).join(' ') ||
    addresses[0];

  if (!resolvedDisplayName) {
    return toolError(
      'At least displayName, firstName/lastName, email, or emails is required.',
      { nextStep: 'Give the contact a name or an email address.' }
    );
  }

  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();

    const contactData = { displayName: resolvedDisplayName };

    // Keep internal spacing in displayName, but split on any whitespace (#608).
    if (firstName) contactData.givenName = firstName;
    if (lastName) contactData.surname = lastName;
    if (!firstName && !lastName && displayName) {
      const [givenName, ...rest] = displayName.split(/\s+/);
      if (rest.length) {
        contactData.givenName = givenName;
        contactData.surname = rest.join(' ');
      }
    }

    if (addresses.length > 0) {
      contactData.emailAddresses = addresses.map((address) => ({
        address,
        name: resolvedDisplayName,
      }));
    }

    if (mobilePhone) contactData.mobilePhone = mobilePhone;
    if (companyName) contactData.companyName = companyName;
    if (jobTitle) contactData.jobTitle = jobTitle;
    if (notes) contactData.personalNotes = notes;

    uncertainNextStep =
      'The contact may have been created. Run `manage-contact action=search` with the name or email address in `query` and check for a match before creating another.';
    const contact = await callGraphAPI(
      accessToken,
      'POST',
      'me/contacts',
      contactData
    );
    const missing = missingIdError(contact, 'a contact', uncertainNextStep);
    if (missing) return missing;

    return {
      content: [
        {
          type: 'text',
          text: `# Contact Created\n\n${formatContact(contact, 'full')}`,
        },
      ],
      _meta: { contactId: contact.id },
    };
  } catch (error) {
    return graphFailureError(error, 'Error creating contact', {
      refused: 'contact creation',
      uncertainNextStep,
    });
  }
}

/**
 * Read what an update must send back to keep it: the other addresses for
 * `email` alone (#508), because Graph replaces the whole list, and a display
 * name Outlook would replace (#533). One read for both. When it can't be read,
 * nothing may be written.
 * @param {string} accessToken
 * @param {string} endpoint
 * @param {object} args - The update's fields; `email` trimmed
 * @returns {Promise<{contact: object, keptName?: string, etag?: string}|{error: object}>}
 *   keptName: the display name to send back, if any; etag: the version read,
 *   when something is sent back, so the write can't undo a newer edit
 */
async function readBeforeUpdate(accessToken, endpoint, args) {
  const forEmail = args.email !== undefined && args.emails === undefined;
  const names = namesToRead(args);
  if (!forEmail && names.length === 0) return { contact: {} };

  const what = [
    forEmail && 'email addresses',
    names.length > 0 && 'display name',
  ]
    .filter(Boolean)
    .join(' and ');
  const failed = `Nothing was changed: the contact's current ${what} couldn't be read`;
  let contact;
  try {
    contact = await callGraphAPI(accessToken, 'GET', endpoint, null, {
      $select: [...(forEmail ? ['emailAddresses'] : []), ...names].join(','),
    });
  } catch (error) {
    return {
      error: graphFailureError(error, failed, {
        refused: 'contact read',
        byStatus: CONTACT_ID_STEPS,
      }),
    };
  }
  const addressesMissing = forEmail && !Array.isArray(contact?.emailAddresses);
  // null is a contact without one; undefined says nothing about it
  const nameMissing = names.length > 0 && contact?.displayName === undefined;
  if (addressesMissing || nameMissing) {
    const lost = addressesMissing ? 'the others' : 'it';
    return {
      error: toolError(`${failed}, so ${lost} couldn't be kept.`, {
        nextStep:
          'Check the contact with manage-contact action=get, then retry.',
      }),
    };
  }

  const keptName =
    names.length > 0 ? displayNameToKeep(contact, args) : undefined;
  if (!forEmail && keptName === undefined) return { contact };
  const etag = contact['@odata.etag'];
  if (!etag) {
    const kept = [
      forEmail && 'other addresses',
      keptName !== undefined && 'display name',
    ].filter(Boolean);
    const instead = [
      forEmail && 'the whole list as `emails`, which replaces every address',
      keptName !== undefined && 'the name to keep as `displayName`',
    ].filter(Boolean);
    return {
      error: toolError(
        `Nothing was changed: Microsoft Graph gave no version for the contact, so a newer edit to its ${kept.join(' or ')} couldn't be ruled out.`,
        { nextStep: `Try again, or pass ${instead.join(', and ')}.` }
      ),
    };
  }
  return { contact, keptName, etag };
}

/**
 * Update contact handler
 */
async function handleUpdateContact(args) {
  const {
    id,
    displayName,
    firstName,
    lastName,
    emails,
    mobilePhone,
    companyName,
    jobTitle,
    notes,
  } = args;
  const email = args.email?.trim();

  if (!id) {
    return toolError('Contact ID is required.', {
      nextStep: CONTACT_ID_NEXT_STEP,
    });
  }
  // "" clears other fields, but here it could only mean losing every address.
  if (email === '' && emails === undefined) {
    return toolError('`email` is blank, so nothing was changed.', {
      nextStep:
        'Pass the new first address as `email`, or leave it out. To remove every address, pass `emails: []`.',
    });
  }

  // Only an explicit empty list should remove every address (#608).
  const addresses = emails === undefined ? null : contactAddresses(args);
  if (emails?.length && addresses.length === 0) {
    return toolError(
      '`emails` contains only blank entries, so nothing was changed.',
      {
        nextStep:
          'Pass the addresses to keep, or pass `emails: []` to remove every address.',
      }
    );
  }

  // Every field the schema offers for update is applied; a call that would
  // send an empty PATCH is refused rather than reported as an update (#366).
  const contactData = {};
  const updatedFields = [];

  if (displayName !== undefined) {
    contactData.displayName = displayName;
    updatedFields.push('displayName');
  }
  if (firstName !== undefined) {
    contactData.givenName = firstName;
    updatedFields.push('firstName');
  }
  if (lastName !== undefined) {
    contactData.surname = lastName;
    updatedFields.push('lastName');
  }
  if (email !== undefined || emails !== undefined) updatedFields.push('emails');
  for (const [field, value, graphField] of [
    ['mobilePhone', mobilePhone, 'mobilePhone'],
    ['companyName', companyName, 'companyName'],
    ['jobTitle', jobTitle, 'jobTitle'],
    ['notes', notes, 'personalNotes'],
  ]) {
    if (value !== undefined) {
      contactData[graphField] = value;
      updatedFields.push(field);
    }
  }

  if (updatedFields.length === 0) {
    return toolError('Nothing to update: no contact field was given.', {
      nextStep:
        'Pass at least one of displayName, firstName, lastName, email, emails, mobilePhone, companyName, jobTitle or notes. To clear firstName, lastName, mobilePhone, companyName, jobTitle or notes, pass `""`; to clear `emails`, pass `[]`. null counts as left out.',
    });
  }

  let attempted = false;
  try {
    const accessToken = await ensureAuthenticated();

    const endpoint = `me/contacts/${idSegment(id)}`;

    const before = await readBeforeUpdate(accessToken, endpoint, {
      ...args,
      email,
    });
    if (before.error) return before.error;
    const { keptName, etag } = before;
    if (keptName !== undefined) contactData.displayName = keptName;

    // `emails` replaces the contact's addresses, after `email` if both are
    // given, and an empty list clears them; `email` alone replaces only the
    // first (#508).
    let addressNote = '';
    if (updatedFields.includes('emails')) {
      const change =
        emails === undefined
          ? replaceFirstAddress(before.contact.emailAddresses, email)
          : replaceAllAddresses(addresses);
      contactData.emailAddresses = change.emailAddresses;
      addressNote = `**Email addresses**: ${inlineText(change.note)}\n\n`;
    }

    attempted = true;
    const contact = await callGraphAPI(
      accessToken,
      'PATCH',
      endpoint,
      contactData,
      ...(etag ? [{}, { 'If-Match': etag }] : [])
    );

    // A display name that was sent back counts as sent
    const kept = keptName !== undefined;
    const nameNote = kept
      ? '**Display name**: kept as it was.\n\n'
      : namesNote(contact, updatedFields);
    return {
      content: [
        {
          type: 'text',
          text: `# Contact Updated\n\n${addressNote}${nameNote}${formatContact(contact, 'full')}`,
        },
      ],
      _meta: {
        contactId: contact.id,
        updatedFields: [...(kept ? ['displayName'] : []), ...updatedFields],
      },
    };
  } catch (error) {
    if (isStaleWrite(error)) {
      return toolError(
        'Contact not updated: it was changed somewhere else at the same moment, so nothing was changed here.',
        {
          nextStep:
            'Check it with manage-contact action=get, then repeat the update if it is still wanted.',
        }
      );
    }
    return graphFailureError(error, 'Error updating contact', {
      refused: 'contact update',
      byStatus: CONTACT_ID_STEPS,
      uncertainNextStep: attempted ? MAYBE_UPDATED_NEXT_STEP : undefined,
    });
  }
}

/**
 * dryRun preview for delete (#274): which contact would be lost. Reads only.
 */
async function previewDeleteContact(accessToken, contactId) {
  const contact = await callGraphAPI(
    accessToken,
    'GET',
    `me/contacts/${idSegment(contactId)}`,
    null,
    { $select: 'displayName,emailAddresses,companyName' }
  );
  const details = [
    ...(contact.emailAddresses || []).map((e) => e.address).filter(Boolean),
    contact.companyName,
  ].filter(Boolean);
  const name = inlineText(contact.displayName) || '(no name)';
  return dryRunResult(
    [
      `Deletes contact '${name}'${details.length > 0 ? ` (${inlineText(details.join('; '))})` : ''}.`,
      "It doesn't go to Deleted Items, and Graph doesn't document a way to restore it (Outlook's \"Recover deleted items\" may work for a limited time, but don't rely on it), so treat it as permanent.",
    ],
    { action: 'delete', contactId, displayName: contact.displayName }
  );
}

/**
 * Delete contact handler
 */
async function handleDeleteContact(args) {
  const contactId = args.id;

  if (!contactId) {
    return toolError('Contact ID is required.', {
      nextStep: CONTACT_ID_NEXT_STEP,
    });
  }

  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();

    // dryRun: say which contact would be lost; delete nothing.
    if (args.dryRun) {
      return await previewDeleteContact(accessToken, contactId);
    }

    const endpoint = `me/contacts/${idSegment(contactId)}`;
    uncertainNextStep =
      'The contact may have been deleted. Check with `manage-contact action=get` using the same `id` before trying again.';
    await callGraphAPI(accessToken, 'DELETE', endpoint);

    return {
      content: [
        {
          type: 'text',
          text: `# Contact Deleted\n\nContact with ID \`${contactId}\` has been deleted.`,
        },
      ],
      _meta: { contactId, deleted: true },
    };
  } catch (error) {
    return graphFailureError(error, 'Error deleting contact', {
      refused: 'contact deletion',
      uncertainNextStep,
      byStatus: CONTACT_ID_STEPS,
    });
  }
}

/** A guest account's sign-in name, which can't receive mail. */
const GUEST_SIGN_IN = /#EXT#@/i;

/**
 * A person's first usable email address, and the sign-in name to show when
 * there is none (#582).
 */
function personAddress({ scoredEmailAddresses, userPrincipalName }) {
  const addresses = (scoredEmailAddresses || [])
    .map((e) => (typeof e?.address === 'string' ? e.address.trim() : ''))
    .filter(Boolean);
  return {
    email: addresses.find((address) => !GUEST_SIGN_IN.test(address)),
    signInName: userPrincipalName || addresses[0],
  };
}

/** The highest `count` of a people search. */
const MAX_PEOPLE_COUNT = 50;

/**
 * Search people handler (relevance-based search via People API)
 */
function handleSearchPeople(args) {
  return withCount(searchPeople, args, ['count'], {
    max: MAX_PEOPLE_COUNT,
    whole: true,
  });
}

/** Search people, with a `count` already checked. */
async function searchPeople(args) {
  const query = args.query;
  const count = args.count ?? 25;

  if (!query) {
    return toolError('Search query is required.');
  }

  try {
    const accessToken = await ensureAuthenticated();

    const endpoint = 'me/people';
    const queryParams = {
      $search: quoteSearchPhrase(query),
      $top: count,
      $select:
        'id,displayName,scoredEmailAddresses,phones,companyName,jobTitle,department,userPrincipalName,personType',
    };

    const response = await callGraphAPI(
      accessToken,
      'GET',
      endpoint,
      null,
      queryParams
    );
    const people = response.value || [];

    const output = [];
    output.push(`# People Search Results\n`);
    output.push(`**Query**: "${query}"`);
    output.push(`**Found**: ${people.length} (sorted by relevance)`);
    output.push('');

    people.forEach((person, index) => {
      output.push(
        `### ${index + 1}. ${inlineText(person.displayName) || '(No name)'}`
      );

      // Person type
      const personType = person.personType?.class || 'Unknown';
      output.push(`**Type**: ${personType}`);

      // Email
      const { email, signInName } = personAddress(person);
      if (email) {
        output.push(`**Email**: ${inlineText(email)}`);
      } else if (signInName) {
        output.push(
          `**Sign-in name**: ${inlineText(signInName)} (no email address was given)`
        );
      }

      // Company info
      if (person.companyName || person.jobTitle) {
        const company = [person.jobTitle, person.companyName]
          .filter(Boolean)
          .join(' at ');
        output.push(`**Position**: ${inlineText(company)}`);
      }
      if (person.department) {
        output.push(`**Department**: ${inlineText(person.department)}`);
      }

      // Phone
      if (person.phones?.length > 0) {
        output.push(`**Phone**: ${inlineText(person.phones[0].number)}`);
      }

      output.push('');
    });

    return {
      content: [{ type: 'text', text: output.join('\n') }],
      _meta: { query, count: people.length },
    };
  } catch (error) {
    return graphFailureError(error, 'Error searching people', {
      refused: 'people search',
    });
  }
}

// Consolidated tool definitions (7 → 2)
const contactsTools = [
  {
    name: 'manage-contact',
    description:
      "Full CRUD over the signed-in user's personal Outlook contacts (destructive: covers `delete`). action=`list` (default) returns contacts from the default folder, or one folder by `folder` (ID) or `folderName`, paged via `skip`/`count` (default 50). action=`list-folders` returns contact folders with names, IDs and parent paths (5 levels deep). action=`search` matches `query` against name/email (default 25). action=`get` returns full detail by `id`. action=`create` adds a contact and returns its `id`. action=`update` patches only the fields passed, by `id` (null leaves a field as it is; fields that can be cleared say how); `email` replaces the first address and keeps the others; `emails` replaces them all. action=`delete` removes the contact by `id`; it skips Deleted Items (treat as permanent); `dryRun: true` shows which contact it is. `outputVerbosity` (minimal/standard/full) sets list/search detail. Covers only your personal contact store; `search-people` ranks contacts, the directory and recent mail.",
    ...toolMetadata('manage-contact', 'Contacts'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'list',
            'list-folders',
            'search',
            'get',
            'create',
            'update',
            'delete',
          ],
          description: 'Action to perform (default: list)',
        },
        // list params
        // No `minimum`, and `count` isn't an integer: most actions ignore
        // these, and a client's filler 0 would be refused on them. list and
        // search check what they use. (#582)
        count: {
          type: 'number',
          description:
            'Number of results, a whole number from 1 (action=list default: 50, max: 100; action=search default: 25, max: 50). A higher number is cut to the maximum and the result says so. Other actions ignore it.',
        },
        skip: {
          type: 'integer',
          description:
            'Pagination offset for action=list, a whole number from 0 (default: 0). Use the value suggested by the previous page response.',
        },
        folder: {
          type: 'string',
          description:
            'Contact folder ID from action=`list-folders` (action=list; default: the default Contacts folder). Not with `folderName`.',
        },
        folderName: {
          type: 'string',
          description:
            'Contact folder display name, matched exactly at any level, ignoring case (action=list). A name two folders share is refused with both IDs. "Contacts" with no folder of that name is the default folder. Not with `folder`.',
        },
        outputVerbosity: {
          type: 'string',
          enum: ['minimal', 'standard', 'full'],
          description:
            'Output detail level (action=list/search, default: standard). minimal: name, email addresses and ID; standard: adds phone numbers, job title and company; full: adds every other field, with notes up to 200 characters (action=get shows up to 40,000).',
        },
        // search params
        query: {
          type: 'string',
          description:
            'Name or part of one, a whole email address, or part of one with its `@`, e.g. `@example.com` (action=search, required)',
        },
        // get/update/delete params
        id: {
          type: 'string',
          description: 'Contact ID (action=get/update/delete, required)',
        },
        // create/update params
        displayName: {
          type: 'string',
          description:
            'Full name (action=create/update). On create, outer whitespace is trimmed from names. If neither `firstName` nor `lastName` is given, the first word of a multi-word `displayName` becomes the given name and the rest becomes the surname. On update, `firstName` and `lastName` stay as they are.',
        },
        firstName: {
          type: 'string',
          description:
            'Given name (action=create/update). Maps to Graph `givenName`. On create without `displayName`, combined with `lastName` to make it. On update, "" clears it. A change without `displayName` makes Outlook rebuild the display name from the first and last name, unless it clears the only one.',
        },
        lastName: {
          type: 'string',
          description:
            'Surname (action=create/update). Maps to Graph `surname`. On update, "" clears it. A change without `displayName` makes Outlook rebuild the display name from the first and last name, unless it clears the only one.',
        },
        email: {
          type: 'string',
          description:
            'Primary email address (action=create/update). Blank on create counts as missing. On update, replaces only the first address and keeps the others; one already on the contact moves to first. With `emails`, it goes first in that list.',
        },
        emails: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Multiple email addresses (action=create/update). Blank entries are skipped. The first address is primary unless `email` is given. On update, replaces every address the contact has, so include any to keep. On update, [] clears them. A non-empty list of blanks without a primary address is refused on update.',
        },
        mobilePhone: {
          type: 'string',
          description:
            'Mobile phone number (action=create/update). On update, "" clears it.',
        },
        companyName: {
          type: 'string',
          description:
            'Company name (action=create/update). On update, "" clears it.',
        },
        jobTitle: {
          type: 'string',
          description:
            'Job title (action=create/update). On update, "" clears it.',
        },
        notes: {
          type: 'string',
          description:
            'Personal notes (action=create/update). On update, replaces all the notes stored (action=get shows them). On update, "" clears it.',
        },
        dryRun: {
          type: 'boolean',
          description:
            'Preview only (action=delete): nothing is deleted. Shows which contact would be removed. Other actions refuse dryRun and change nothing. Default false.',
        },
      },
      additionalProperties: false,
      required: [],
    },
    handler: async (args) => {
      const action = args.action || 'list';
      if (args.dryRun && action !== 'delete') {
        return dryRunUnsupported('manage-contact', action, 'delete');
      }
      switch (action) {
        case 'search':
          return handleSearchContacts(args);
        case 'get':
          return handleGetContact(args);
        case 'create':
          return handleCreateContact(args);
        case 'update':
          return handleUpdateContact(args);
        case 'delete':
          return handleDeleteContact(args);
        case 'list':
          return handleListContacts(args);
        case 'list-folders':
          return handleListContactFolders(args);
        default:
          return toolError(
            `Unknown action '${action}'. Valid actions: list, list-folders, search, get, create, update, delete.`
          );
      }
    },
  },
  {
    name: 'search-people',
    description:
      'Relevance-ranked search across personal contacts, organisation directory, and recent communications via the Microsoft Graph People API (read-only). Returns the name, type, email address (or the sign-in name when none is given), position, department and phone of each person, most relevant first, for "who is X?" or "who do I email about Y?" lookups. For entries from your personal contact store only, use `manage-contact` action=`search`.',
    ...toolMetadata('search-people', 'People Search'),
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query (name, email, company)',
        },
        count: {
          type: 'integer',
          minimum: 1,
          description:
            'Maximum results to return (default: 25, max: 50). A higher number is cut to 50 and the result says so.',
        },
      },
      additionalProperties: false,
      required: ['query'],
    },
    handler: handleSearchPeople,
  },
];

module.exports = {
  contactsTools,
  handleListContacts,
  handleListContactFolders,
  handleSearchContacts,
  handleGetContact,
  handleCreateContact,
  handleUpdateContact,
  handleDeleteContact,
  handleSearchPeople,
};

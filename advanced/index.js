/**
 * Advanced module for Outlook Assistant server
 *
 * Provides:
 * - Shared mailbox access
 * - Meeting room search
 *
 * Note: Message flag handlers are still exported from here but their tool
 * definitions have moved to the email module's `update-email` tool.
 */
const { callGraphAPI, callGraphAPIBatch } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const { withCount } = require('../email/count');
const { FIELD_PRESETS } = require('../utils/field-presets');
const {
  tableCell,
  bodyPreviewLine,
  formatDate,
  inlineText,
  inlineTimeZone,
  itemText,
  shortAddress,
} = require('../utils/response-formatter');
const config = require('../config');
const {
  buildMailboxPrefix,
  buildWriteMailboxPrefix,
  namedMailbox,
} = require('../utils/mailbox');
const { resolveFolder } = require('../folder/resolve');
const {
  getAllFoldersHierarchy,
  inTreeOrder,
  ID_ONLY,
} = require('../folder/list');
const {
  InvalidDateTimeError,
  formatMoment,
  toGraphDateTimeTimeZone,
  zonedParts,
  wallTimeMs,
} = require('../utils/datetime');
const { toolMetadata } = require('../utils/risk-classes');
const { clipText, clipWithMark } = require('../utils/clip-text');
const { spanOf, olderMail } = require('../utils/older-mail');
const {
  toolError,
  nextStepText,
  AUTH_NEXT_STEP,
} = require('../utils/tool-error');
const { currentCall, throwIfCancelled } = require('../utils/cancellation');
const {
  isCancelled,
  RETRY_NEXT_STEP,
  isLongThrottle,
  retryNextStep,
  throttleWait,
  failureDetails,
  failureLabel,
  failureReason,
  graphFailureError,
  listRows,
  batchNextSteps,
  failedItem,
  positionRanges,
  failureLines,
  batchFailureError,
  ownError,
  isOwnError,
  isUnknownMailbox,
  FRESH_MESSAGE_ID_NEXT_STEP,
} = require('../utils/graph-failure');

/** A 400 or 404 on a message: the ID is stale or malformed (#408). */
const MESSAGE_ID_STEPS = {
  400: FRESH_MESSAGE_ID_NEXT_STEP,
  404: FRESH_MESSAGE_ID_NEXT_STEP,
};

/**
 * "Couldn't flag the message" / "Couldn't flag any of the 3 messages":
 * a batch in which every message failed (#420).
 * @param {string} verb - e.g. "flag"
 * @param {number} count - Messages in the batch
 * @param {string} [after] - Words after the object, e.g. " complete"
 */
function noMessageUpdated(verb, count, after = '') {
  const object = count === 1 ? 'the message' : `any of the ${count} messages`;
  return `Couldn't ${verb} ${object}${after}`;
}

/**
 * Per-message flag results (#420): every message failed → the tool error
 * with the failures' next step; some failed → the result, its error lines
 * and one next step for them.
 */
function flagBatchResult(output, results, errors, failures, meta, opts) {
  const { summary } = opts;
  const writeOptions = {
    ...opts.failureOptions,
    safeToRepeat: true,
    uncertainNextStep:
      'The flag may have been changed. Check the flag on each affected message in Outlook before trying again.',
  };
  // A retried GET can have the same status as an uncertain PATCH (#585).
  const failureOptions = (i) =>
    failures[i].readFailed ? opts.failureOptions : writeOptions;
  const unread = failures.filter((f) => f.readFailed).map((f) => f.position);
  const note = unread.length
    ? `Couldn't read the flag on message(s) ${positionRanges(unread)}. Nothing was changed for those entries.`
    : '';
  if (results.length === 0 && failures.length > 0) {
    return {
      ...batchFailureError(summary, failures, failureOptions, note),
      _meta: meta,
    };
  }
  if (errors.length > 0) {
    output.push(`\n${errors.length} error(s):`);
    output.push(...failureLines(failures));
    if (note) output.push(note);
    const step = nextStepText(
      batchNextSteps(
        failures.map((f) => f.error),
        failureOptions
      )
    );
    if (step) output.push(`\n${step}`);
  }
  return {
    content: [{ type: 'text', text: output.join('\n') }],
    _meta: meta,
  };
}

/**
 * Format an email for display (simplified)
 */
function formatEmail(email, verbosity = 'standard') {
  if (verbosity === 'minimal') {
    return {
      id: email.id,
      subject: email.subject,
      from: email.from?.emailAddress?.address,
    };
  }

  return {
    id: email.id,
    subject: email.subject,
    from: email.from?.emailAddress
      ? {
          name: email.from.emailAddress.name,
          address: email.from.emailAddress.address,
        }
      : null,
    receivedDateTime: email.receivedDateTime,
    bodyPreview: email.bodyPreview,
    isRead: email.isRead,
    hasAttachments: email.hasAttachments,
    flag: email.flag,
  };
}

/**
 * What to say when Graph links to a next page (#509). It also does that when
 * nothing is left (#486), so this never says there are more. There is no page
 * cursor yet (#286): it names what reaches the rest today.
 * @param {number} pageSize - Emails asked for, at most 50
 * @param {object|null} [older] - From `olderMail`; none on an empty page
 * @returns {string}
 */
function moreEmailsNote(pageSize, older) {
  if (older?.raiseOnly) {
    return `There may be more emails. To see any, ${older.advice}.`;
  }
  const raise = pageSize < 50 ? 'raise `count` (up to 50), or ' : '';
  const search = `There may be more emails. To see any, ${raise}use \`search-emails\` with the same \`sharedMailbox\``;
  if (!older) return `${search} and this folder's name or ID as \`folder\`.`;
  return `${search}, this folder's name or ID as \`folder\` and, for older ones, ${older.setting}.`;
}

/**
 * Access shared mailbox handler.
 *
 * Refuses before signing in or any Graph request while OUTLOOK_SHARED_MAILBOX
 * is off (#338), through buildMailboxPrefix like every other tool that takes
 * a mailbox. With it on, `folder` takes a well-known name, a custom/localized
 * name, a nested path or a folder ID, and `listFolders` is available.
 */
function handleAccessSharedMailbox(args) {
  // A folder walk ignores a valid count, even one over 50 (#587).
  if (args.listFolders && Number.isSafeInteger(args.count) && args.count > 0) {
    return readSharedMailbox(args);
  }
  return withCount(readSharedMailbox, args, ['count'], { whole: true });
}

async function readSharedMailbox(args) {
  // F-46: accept `email` as alias for `sharedMailbox`. The original
  // param name is awkward; most callers reach for `email` first.
  const { folder, folderId, count, outputVerbosity, listFolders } = args;
  const sharedMailbox = namedMailbox(args);

  if (!sharedMailbox) {
    return toolError(
      "Shared mailbox email address is required (e.g., 'shared@company.com').",
      { nextStep: 'Pass the mailbox address as `sharedMailbox`.' }
    );
  }

  // Enforce the opt-in before authentication, folder resolution or any Graph
  // request, exactly as the other mailbox-taking tools do.
  let mailboxPrefix;
  try {
    mailboxPrefix = buildMailboxPrefix(sharedMailbox);
  } catch (error) {
    // An ownError: our own text, with the same next step as every tool.
    return toolError(error.message, { nextStep: error.nextStep });
  }
  if (mailboxPrefix === 'me') {
    return toolError('access-shared-mailbox reads another mailbox.', {
      nextStep:
        'Pass its email address as `sharedMailbox`. To read your own mailbox, use `search-emails`.',
    });
  }

  // listFolders mode: enumerate the shared mailbox's folder tree so callers
  // can discover custom subfolder names/IDs to read from.
  if (listFolders) {
    return handleListSharedMailboxFolders(sharedMailbox, args);
  }

  const mailFolder = folder || 'inbox';
  const pageSize = count ?? 25;
  const verbosity = outputVerbosity || 'standard';

  try {
    const accessToken = await ensureAuthenticated();

    // Resolve the requested folder to an ID/well-known segment scoped to the
    // shared mailbox. A raw `folderId` (from `listFolders`) is used as-is;
    // otherwise custom and localized folder names are resolved via the tree.
    let resolvedFolder;
    let folderLabel = mailFolder;
    try {
      const resolved = await resolveFolder(accessToken, {
        id: folderId,
        name: mailFolder,
        mailbox: sharedMailbox,
        params: { path: 'folder', id: 'folderId' },
      });
      resolvedFolder = resolved.id;
      // `folderId` wins over `folder`, so name what it led to.
      if (folderId) folderLabel = resolved.displayName || folderId;
      // A shortcut such as `spam` is named as the folder it led to (#539).
      else if (folder) folderLabel = resolved.path || folder;
    } catch (resolveError) {
      // Only the resolver's own not-found/ambiguous messages get the
      // discovery hint — a Graph error (access denied, 5xx) must fall
      // through to the generic handler below rather than masquerading as
      // "folder not found" (#408: recognised by origin, not by text).
      // A Graph 404 for a folder the caller named (a stale folderId, a
      // well-known folder this mailbox lacks) is a folder problem too,
      // reported by status and code.
      const folderGone =
        (folderId || folder) &&
        failureDetails(resolveError).status === 404 &&
        !isUnknownMailbox(resolveError, sharedMailbox);
      if (!isOwnError(resolveError) && !folderGone) {
        throw resolveError;
      }
      const reason = folderGone
        ? `Folder "${folderId || mailFolder}" not found (${failureLabel(resolveError)}).`
        : resolveError.message;
      return toolError(`${reason}\n\nSearched in ${sharedMailbox}.`, {
        nextStep:
          'List its folders first to get exact names/IDs: `access-shared-mailbox` with `listFolders: true`, or the ' +
          `\`folders\` tool with \`action: list\`, \`sharedMailbox: "${sharedMailbox}"\`.`,
      });
    }

    // Build endpoint for shared mailbox
    const endpoint = `${mailboxPrefix}/mailFolders/${idSegment(resolvedFolder)}/messages`;
    const fieldSet = verbosity === 'minimal' ? 'shared-minimal' : 'shared-list';
    const queryParams = {
      $top: pageSize.toString(),
      $orderby: 'receivedDateTime desc',
      $select: FIELD_PRESETS[fieldSet].join(','),
    };

    const response = await callGraphAPI(
      accessToken,
      'GET',
      endpoint,
      null,
      queryParams
    );

    const messages = listRows(response);
    const hasMore = Boolean(response['@odata.nextLink']);

    if (messages.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: hasMore
              ? `Graph returned an empty page for ${sharedMailbox}/${folderLabel}. ${moreEmailsNote(pageSize)}`
              : `No emails found in ${sharedMailbox}/${folderLabel}.\n\nNote: Make sure you have access to this shared mailbox and the Mail.Read.Shared permission is granted.`,
          },
        ],
        _meta: {
          sharedMailbox,
          folder: folderLabel,
          count: 0,
          hasMore,
          messages: [],
        },
      };
    }

    const older = hasMore
      ? olderMail(spanOf(messages), pageSize < 50 ? undefined : { raise: '' })
      : null;

    const output = [];
    output.push(`# Shared Mailbox: ${sharedMailbox}`);
    output.push(`**Folder**: ${folderLabel} | **Count**: ${messages.length}\n`);

    if (verbosity === 'minimal') {
      messages.forEach((msg, i) => {
        const subject = inlineText(msg.subject);
        output.push(`${i + 1}. ${subject ? `**${subject}**` : '(no subject)'}`);
        output.push(
          `   From: ${inlineText(shortAddress(msg.from)) || 'Unknown'}`
        );
      });
    } else {
      output.push('| # | Subject | From | Date | Read | Preview |');
      output.push('|---|---------|------|------|------|---------|');
      messages.forEach((msg, i) => {
        const date = tableCell(formatDate(msg.receivedDateTime));
        const preview = bodyPreviewLine(
          msg.bodyPreview,
          verbosity === 'full' ? config.DEFAULT_LIMITS.bodyPreviewLength : 80
        );
        const from =
          msg.from?.emailAddress?.name ||
          msg.from?.emailAddress?.address ||
          'Unknown';
        const read = msg.isRead ? 'Y' : 'N';
        const attach = msg.hasAttachments ? ' 📎' : ''; // #367
        const subject = clipWithMark(msg.subject || '(no subject)', 40);
        output.push(
          `| ${i + 1} | ${tableCell(inlineText(subject))}${attach} | ${tableCell(inlineText(clipText(from, { units: 20 })))} | ${date} | ${read} | ${tableCell(inlineText(preview))} |`
        );
      });
    }

    if (verbosity === 'full') {
      output.push('\n## Message IDs');
      messages.forEach((msg, i) => {
        output.push(`${i + 1}. \`${msg.id}\``);
      });
    }

    if (hasMore) {
      output.push(`\n---\n_${moreEmailsNote(pageSize, older)}_`);
    }

    return {
      content: [
        {
          type: 'text',
          text: output.join('\n'),
        },
      ],
      _meta: {
        sharedMailbox,
        folder: folderLabel,
        count: messages.length,
        hasMore,
        ...(older?.before && { nextReceivedBefore: older.before }),
        messages: messages.map((m) => formatEmail(m, verbosity)),
      },
    };
  } catch (error) {
    // By the Graph status, never by text in the message; a 401/403 gets
    // the shared access error, anything else status and code only (#408).
    if (
      failureDetails(error).status === 404 &&
      !isUnknownMailbox(error, sharedMailbox)
    ) {
      return toolError(
        `Shared mailbox "${sharedMailbox}" not found, or you can't access it. Please verify the email address.`,
        {
          nextStep:
            'Check the address with the user. Run `auth` with action=about to check the granted shared-mailbox scopes.',
        }
      );
    }

    return graphFailureError(error, 'Error accessing shared mailbox', {
      sharedMailbox,
      refused: 'shared mailbox read',
    });
  }
}

/**
 * Enumerate a shared mailbox's folder hierarchy.
 *
 * Lists the full folder tree (recursively) of a shared/delegated mailbox so
 * callers can discover custom subfolder names, paths, and IDs — the values
 * needed to read or search those folders.
 * @param {string} sharedMailbox - Shared mailbox email address
 * @param {object} args - Tool arguments (outputVerbosity)
 * @returns {object} - MCP response
 */
async function handleListSharedMailboxFolders(sharedMailbox, args) {
  const verbosity = args.outputVerbosity || 'standard';

  try {
    const accessToken = await ensureAuthenticated();

    const { folders, warnings, step, idNote } = await getAllFoldersHierarchy(
      accessToken,
      true,
      sharedMailbox
    );

    if (!folders || folders.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: `No folders found in ${sharedMailbox}.\n\nNote: Make sure you have delegate access to this shared mailbox and the Mail.Read.Shared permission is granted.`,
          },
        ],
      };
    }

    const output = [];
    output.push(`# Shared Mailbox Folders: ${sharedMailbox}`);
    output.push(
      `**Folders**: ${folders.length}${warnings.length > 0 ? ' (partial)' : ''}\n`
    );

    inTreeOrder(folders).forEach((f) => {
      const indent = '  '.repeat(f.depth - 1);
      let line = `${indent}- ${f.displayName}`;
      const total = f.totalItemCount || 0;
      const unread = f.unreadItemCount || 0;
      line += ` (${total} items${unread > 0 ? `, ${unread} unread` : ''})`;
      // At `full` the ID is on its own line below.
      if (f.idOnly && verbosity !== 'full') line += ` [id: ${f.id}]`;
      if (f.idOnly) line += ID_ONLY;
      output.push(line);
      if (verbosity === 'full') {
        output.push(`${indent}  path: \`${f.path}\``);
        output.push(`${indent}  id: \`${f.id}\``);
      }
    });

    if (warnings.length > 0) {
      output.push(
        `\n**Partial listing — ${warnings.length} branch(es) incomplete:**`
      );
      warnings.forEach((w) => output.push(`- ${w}`));
      if (step) output.push(`\n${step}`);
    }

    if (idNote) output.push(`\n${idNote}`);

    output.push(
      '\nRead a folder with `access-shared-mailbox` using its name, ' +
        'path (e.g. `Inbox/Subfolder`), or `folderId`.'
    );

    return {
      content: [
        {
          type: 'text',
          text: output.join('\n'),
        },
      ],
      _meta: {
        sharedMailbox,
        folderCount: folders.length,
        partial: warnings.length > 0,
        warnings,
        folders: folders.map((f) => ({
          id: f.id,
          displayName: f.displayName,
          folderPath: f.path,
          parentFolderId: f.parentFolderId,
          totalItemCount: f.totalItemCount,
          unreadItemCount: f.unreadItemCount,
        })),
      },
    };
  } catch (error) {
    // A 401/403 by status gets the shared access error; anything else
    // status and code only (#408).
    return graphFailureError(error, 'Error listing shared mailbox folders', {
      sharedMailbox,
      refused: 'shared mailbox folder listing',
    });
  }
}

/**
 * Default follow-up start for a flag with only a due date: 09:00 in
 * DEFAULT_TIMEZONE on the due's local date, or the due itself when the due is
 * earlier than that (a start after the due would be nonsense).
 */
function deriveFlagStart(due) {
  const { DEFAULT_TIMEZONE } = config;
  let wall;
  if (due.timeZone === DEFAULT_TIMEZONE) {
    wall = due.dateTime;
  } else {
    const parts = zonedParts(Date.parse(`${due.dateTime}Z`), DEFAULT_TIMEZONE);
    if (!parts) return { ...due };
    wall = `${parts.date}T${parts.time}`;
  }
  const nineAm = `${wall.slice(0, 10)}T09:00:00`;
  // Same zone and fixed-width prefix, so string order is time order.
  return wall < nineAm
    ? { ...due }
    : { dateTime: nineAm, timeZone: DEFAULT_TIMEZONE };
}

function startsAfterDue(start, due) {
  // Compare wall clocks as given, even in a skipped hour (#585).
  if (start.timeZone === due.timeZone) {
    return Date.parse(`${start.dateTime}Z`) > Date.parse(`${due.dateTime}Z`);
  }
  return wallTimeMs(start) > wallTimeMs(due);
}

// A refusal must still distinguish two instants in the same minute (#585).
function describeFlagTime(envelope, { precise, asWritten } = {}) {
  const ms = wallTimeMs(envelope);
  if (asWritten || !Number.isFinite(ms)) {
    return `${inlineText(envelope.dateTime)} ${inlineTimeZone(envelope.timeZone)}`;
  }
  return formatMoment(new Date(ms).toISOString(), { precise });
}

// Graph replaces the date on every completion, even clearing it if omitted
// (#585). Keep one outcome per position because IDs can repeat.
async function checkCompletions(accessToken, messages) {
  const reads = await callGraphAPIBatch(
    accessToken,
    messages.map(({ path }) => ({
      method: 'GET',
      path,
      queryParams: { $select: 'flag' },
    }))
  );
  let kept = 0;
  reads.forEach(({ value, error }, index) => {
    const message = messages[index];
    const status = value?.flag?.flagStatus;
    if (error || typeof status !== 'string' || !status.trim()) {
      message.readFailed = true;
      message.error =
        error ||
        ownError("its flag status couldn't be read", {
          nextStep: 'Retry the messages listed.',
        });
    } else if (status === 'complete') {
      message.alreadyComplete = true;
      if (value.flag.completedDateTime?.dateTime) kept++;
    }
  });
  return kept;
}

/**
 * Report each entry in order, whether it worked or not (#245, #585).
 * @param {number[]} [places] - Where each ID was in the caller's list, from 1
 */
async function patchFlags(accessToken, prefix, ids, flag, places) {
  const messages = ids.map((id) => ({
    id,
    path: `${prefix}/messages/${idSegment(id)}`,
  }));
  const kept =
    flag.flagStatus === 'complete'
      ? await checkCompletions(accessToken, messages)
      : 0;
  const pending = messages.filter((m) => !m.error && !m.alreadyComplete);
  if (pending.length) {
    const writes = await callGraphAPIBatch(
      accessToken,
      pending.map(({ path }) => ({ method: 'PATCH', path, body: { flag } }))
    );
    writes.forEach(({ error, unconfirmed }, index) => {
      if (error) Object.assign(pending[index], { error, unconfirmed });
    });
  }
  const results = [];
  const errors = [];
  const failures = [];
  messages.forEach((message, index) => {
    const { id, error, unconfirmed, alreadyComplete, readFailed } = message;
    if (!error) {
      results.push({
        id,
        success: true,
        ...(alreadyComplete && { alreadyComplete }),
      });
      return;
    }
    // Status and code only, never the Graph body (#408).
    errors.push({
      id,
      error: failureReason(error),
      ...(unconfirmed && { unconfirmed }),
    });
    const place = places?.[index] ?? index + 1;
    failures.push({
      ...failedItem('Message', place, id, error, unconfirmed),
      readFailed,
    });
  });
  return { results, errors, failures, kept };
}

/**
 * update-email flag, unflag or complete without a message: in the names that
 * tool takes (#288).
 */
const flagIdsRequired = () =>
  toolError('A message ID is required: `id` or `ids`.', {
    nextStep:
      'Pass `id` with one message ID or `ids` with a list of them, e.g. from search-emails, then retry.',
  });

/**
 * Set message flag handler
 */
async function handleSetMessageFlag(args) {
  const {
    messageId,
    messageIds,
    dueDateTime,
    startDateTime,
    reminderDateTime: _reminderDateTime,
  } = args;
  const prefix = buildWriteMailboxPrefix(namedMailbox(args));

  // Support single ID or array
  const ids = messageIds || (messageId ? [messageId] : []);

  if (ids.length === 0) {
    return flagIdsRequired();
  }

  // Build flag object. Zoned values (Z/offset) are sent as the same instant in
  // UTC; zone-less values are read in DEFAULT_TIMEZONE. Bad dates are refused
  // here, before authenticating or calling Graph.
  const flag = {
    flagStatus: 'flagged',
  };
  try {
    if (startDateTime) {
      flag.startDateTime = toGraphDateTimeTimeZone(
        startDateTime,
        'startDateTime'
      );
    }
    if (dueDateTime) {
      flag.dueDateTime = toGraphDateTimeTimeZone(dueDateTime, 'dueDateTime');
      // Graph requires startDateTime when dueDateTime is set.
      if (!flag.startDateTime) {
        flag.startDateTime = deriveFlagStart(flag.dueDateTime);
      } else if (startsAfterDue(flag.startDateTime, flag.dueDateTime)) {
        const { startDateTime: start, dueDateTime: due } = flag;
        // A skipped hour can reverse or erase the order on display (#585).
        const display = {
          asWritten: wallTimeMs(start) <= wallTimeMs(due),
          precise: describeFlagTime(start) === describeFlagTime(due),
        };
        return toolError(
          `startDateTime (${describeFlagTime(start, display)}) is after dueDateTime (${describeFlagTime(due, display)}).`,
          {
            nextStep:
              'Set startDateTime at or before dueDateTime, or omit startDateTime, then retry.',
          }
        );
      }
    }
  } catch (error) {
    if (error instanceof InvalidDateTimeError) {
      return toolError(error.message, {
        nextStep: 'Include a time with each flag date, then retry.',
      });
    }
    throw error;
  }

  try {
    const accessToken = await ensureAuthenticated();

    const { results, errors, failures } = await patchFlags(
      accessToken,
      prefix,
      ids,
      flag,
      args.places
    );

    const output = [];

    if (results.length > 0) {
      output.push(`Flagged ${results.length} message(s) for follow-up`);

      if (flag.dueDateTime) {
        output.push(`**Due**: ${describeFlagTime(flag.dueDateTime)}`);
      }
      if (flag.startDateTime) {
        output.push(`**Start**: ${describeFlagTime(flag.startDateTime)}`);
      }
    }

    return flagBatchResult(
      output,
      results,
      errors,
      failures,
      { successful: results.length, failed: errors.length, results, errors },
      {
        summary: noMessageUpdated('flag', ids.length),
        failureOptions: {
          sharedMailbox: namedMailbox(args),
          refused: 'flag update',
          byStatus: MESSAGE_ID_STEPS,
        },
      }
    );
  } catch (error) {
    return graphFailureError(error, 'Error setting message flag', {
      sharedMailbox: namedMailbox(args),
      refused: 'flag update',
      byStatus: MESSAGE_ID_STEPS,
    });
  }
}

/**
 * Clear message flag handler
 */
async function handleClearMessageFlag(args) {
  const { messageId, messageIds, markComplete } = args;
  const prefix = buildWriteMailboxPrefix(namedMailbox(args));

  // Support single ID or array
  const ids = messageIds || (messageId ? [messageId] : []);

  if (ids.length === 0) {
    return flagIdsRequired();
  }

  try {
    const accessToken = await ensureAuthenticated();

    // Determine flag status
    const flag = {
      flagStatus: markComplete ? 'complete' : 'notFlagged',
    };

    // Graph keeps only the UTC day. Use one instant for the batch (#585).
    if (markComplete) {
      flag.completedDateTime = toGraphDateTimeTimeZone(
        new Date().toISOString(),
        'completedDateTime'
      );
    }

    const { results, errors, failures, kept } = await patchFlags(
      accessToken,
      prefix,
      ids,
      flag,
      args.places
    );

    const action = markComplete ? 'marked complete' : 'cleared';
    const output = [];

    const skipped = results.filter((r) => r.alreadyComplete).length;
    if (results.length > skipped) {
      output.push(`${results.length - skipped} message(s) ${action}`);
    }
    if (kept) {
      output.push(
        `${kept} message(s) were already complete; the completion date was kept`
      );
    }
    if (skipped > kept) {
      output.push(
        `${skipped - kept} message(s) were already complete; nothing was changed`
      );
    }

    return flagBatchResult(
      output,
      results,
      errors,
      failures,
      {
        action: markComplete ? 'complete' : 'cleared',
        successful: results.length,
        failed: errors.length,
        results,
        errors,
      },
      {
        summary: markComplete
          ? noMessageUpdated('mark', ids.length, ' complete')
          : noMessageUpdated('clear the flag on', ids.length),
        failureOptions: {
          sharedMailbox: namedMailbox(args),
          refused: 'flag update',
          byStatus: MESSAGE_ID_STEPS,
        },
      }
    );
  } catch (error) {
    return graphFailureError(error, 'Error clearing message flag', {
      sharedMailbox: namedMailbox(args),
      refused: 'flag update',
      byStatus: MESSAGE_ID_STEPS,
    });
  }
}

/** Most pages of `places/microsoft.graph.room` read (100 rooms per page). */
const ROOM_PAGE_CAP = 10;

/**
 * `findRooms` exists only on the beta endpoint (v1.0 always 404s), so the
 * fallback names the beta URL in full. Beta APIs can change without notice.
 * It needs only User.Read but returns at most the first 100 rooms, as
 * `{ name, address }` pairs with no building, floor or capacity.
 */
const FIND_ROOMS_BETA_URL = 'https://graph.microsoft.com/beta/me/findRooms';

const PLACE_SCOPE_NOTE =
  "Listing rooms through Graph `places` needs the Place.Read.All permission (admin consent), and this server doesn't request that scope yet (tracked in #337)";

/**
 * Graph says so outright for a personal account (live, 2026-10-08):
 * `400 … This API is not supported for MSA accounts`.
 */
function isPersonalAccountError(error) {
  return /not supported for MSA accounts/i.test(error?.message || '');
}

/** A refusal for want of permission: missing Place.Read.All consent. */
function isPermissionError(error) {
  return (
    failureDetails(error).status === 403 ||
    /ErrorAccessDenied|Authorization_RequestDenied|Forbidden/i.test(
      error?.message || ''
    )
  );
}

// A missing list says nothing about whether there are rooms (#584).
function roomRows(response) {
  if (!Array.isArray(response?.value)) {
    throw ownError('missing room list', { nextStep: RETRY_NEXT_STEP });
  }
  return response.value;
}

// A fallback with the same account cannot resolve these failures (#584).
function throwIfRoomSearchStopped(error) {
  throwIfCancelled(currentCall());
  const { status } = failureDetails(error);
  if (isCancelled(error) || status === 401 || status === 429) throw error;
}

function roomNextStep(error) {
  const { status } = failureDetails(error);
  if (status === 401) return AUTH_NEXT_STEP;
  if (status === 403) return batchNextSteps([error]);
  // Even a short wait can outlast the client's last retry (#584).
  if (status === 429 && error.retryAfter > 0 && !isLongThrottle(error)) {
    return `Wait at least ${throttleWait(error.retryAfter)}, then retry.`;
  }
  return retryNextStep(error);
}

function roomMiss(roomsRead, truncated) {
  if (!truncated) {
    return 'No meeting rooms found matching your criteria.\n\nTry broadening your search or check if rooms are configured in your organisation.';
  }
  if (!roomsRead) return 'The search stopped before it read any rooms.';
  if (roomsRead === 1) {
    return 'Only 1 room was read. It does not match your criteria.';
  }
  return `None of the ${roomsRead} rooms read matches your criteria.`;
}

// readMatches limits distinct IDs. Here we count pages and keep every row (#584).
async function listPlacesRooms(accessToken) {
  const rooms = [];
  let path = 'places/microsoft.graph.room';
  try {
    for (let page = 0; path && page < ROOM_PAGE_CAP; page++) {
      const response = await callGraphAPI(accessToken, 'GET', path);
      rooms.push(...roomRows(response));
      path = response['@odata.nextLink'];
    }
  } catch (error) {
    if (isCancelled(error) || !rooms.length) throw error;
    return { rooms, truncated: true, pageError: error };
  }
  return { rooms, truncated: Boolean(path) };
}

/** Try beta findRooms only when places failed before returning any rooms. */
async function handleFindMeetingRooms(args) {
  const { query, building, floor, capacity, outputVerbosity } = args;
  const verbosity = outputVerbosity || 'standard';

  try {
    const accessToken = await ensureAuthenticated();

    let rooms = [];
    let source = 'places';
    let truncated = false;
    let pageError;
    const notes = [];

    try {
      ({ rooms, truncated, pageError } = await listPlacesRooms(accessToken));
    } catch (placesError) {
      throwIfRoomSearchStopped(placesError);
      if (isPersonalAccountError(placesError)) {
        return toolError(
          "Meeting rooms are a Microsoft 365 (work or school) feature. Graph doesn't support room lookup for personal Microsoft accounts (Outlook.com, Hotmail, Live), so there are no rooms to find.",
          {
            nextStep:
              'Sign in with a Microsoft 365 work or school account to look up rooms.',
          }
        );
      }
      const placesWhy = isPermissionError(placesError)
        ? `${PLACE_SCOPE_NOTE}, so Graph refused it.`
        : `Graph \`places\` failed (${failureReason(placesError)}).`;
      try {
        const roomsResponse = await callGraphAPI(
          accessToken,
          'GET',
          FIND_ROOMS_BETA_URL
        );
        rooms = roomRows(roomsResponse).map((r) => ({
          displayName: r.name,
          emailAddress: r.address,
        }));
        source = 'findRooms-beta';
        truncated =
          Boolean(roomsResponse['@odata.nextLink']) || rooms.length >= 100;
        notes.push(
          `_Listed with the beta \`findRooms\` call (names and addresses only, at most the first 100 rooms in the organisation). ${placesWhy}_`
        );
      } catch (findRoomsError) {
        throwIfRoomSearchStopped(findRoomsError);
        const explanation = isPermissionError(placesError)
          ? `Couldn't list meeting rooms. ${PLACE_SCOPE_NOTE}, so Graph refused it (403).`
          : `Couldn't list meeting rooms. ${placesWhy}`;
        return toolError(
          `${explanation}\n\nThe fallback, the beta \`findRooms\` call (needs only User.Read), also failed (${failureReason(findRoomsError)}).`,
          {
            nextStep:
              "If you know the room's email address, add it to `create-event` as an attendee with type `resource`.",
          }
        );
      }
    }

    throwIfCancelled(currentCall());
    if (source === 'findRooms-beta') {
      // findRooms carries no building, floor or capacity, so filtering on
      // them would drop every room. Say so rather than return nothing.
      const unchecked = [
        ['building', building],
        ['floor', floor],
        ['capacity', capacity],
      ]
        .filter(([, value]) => value !== undefined && value !== null)
        .map(([name]) => `\`${name}\``);
      if (unchecked.length > 0) {
        notes.push(
          `_${unchecked.join(', ')} ${unchecked.length === 1 ? 'was' : 'were'} not applied: \`findRooms\` returns no building, floor or capacity._`
        );
      }
    }

    // Apply filters
    const roomsRead = rooms.length;
    if (query) {
      const q = query.toLowerCase();
      rooms = rooms.filter(
        (r) =>
          r.displayName?.toLowerCase().includes(q) ||
          r.emailAddress?.toLowerCase().includes(q) ||
          r.nickname?.toLowerCase().includes(q)
      );
    }

    const placeFilters = source === 'places';

    if (building && placeFilters) {
      const b = building.toLowerCase();
      rooms = rooms.filter((r) => r.building?.toLowerCase().includes(b));
    }

    if (floor !== undefined && placeFilters) {
      rooms = rooms.filter((r) => r.floorNumber === floor);
    }

    if (capacity && placeFilters) {
      rooms = rooms.filter((r) => r.capacity >= capacity);
    }

    let searchFailure;
    if (pageError) {
      searchFailure = isOwnError(pageError)
        ? failureReason(pageError)
        : failureLabel(pageError);
      notes.push(
        `The room list is incomplete because a page failed (${searchFailure}).`,
        nextStepText(roomNextStep(pageError))
      );
    } else if (truncated && source === 'places') {
      const state = rooms.length ? 'may be' : 'is';
      notes.push(
        `_Only the first ${ROOM_PAGE_CAP} pages of rooms were read, so the list ${state} incomplete._`
      );
    }
    const meta = {
      count: rooms.length,
      rooms,
      source,
      truncated,
      ...(searchFailure && { searchFailure }),
    };
    if (rooms.length === 0) {
      const text = [roomMiss(roomsRead, truncated), ...notes].join('\n\n');
      return {
        content: [{ type: 'text', text }],
        _meta: meta,
      };
    }

    const output = [];
    output.push(`# Meeting Rooms (${rooms.length})\n`);

    if (verbosity === 'minimal') {
      rooms.forEach((room) => {
        output.push(
          `- ${itemText(room.displayName || room.name) || '(no name)'} (${inlineText(room.emailAddress)})`
        );
      });
    } else {
      rooms.forEach((room) => {
        output.push(
          `## ${inlineText(room.displayName || room.name) || '(no name)'}`
        );
        output.push(`**Email**: ${inlineText(room.emailAddress || 'N/A')}`);

        if (room.capacity) {
          output.push(`**Capacity**: ${inlineText(room.capacity)}`);
        }
        if (room.building) {
          output.push(`**Building**: ${inlineText(room.building)}`);
        }
        if (typeof room.floorNumber === 'number') {
          output.push(`**Floor**: ${room.floorNumber}`);
        }
        if (room.floorLabel) {
          output.push(`**Floor Label**: ${inlineText(room.floorLabel)}`);
        }

        if (verbosity === 'full') {
          if (room.audioDeviceName) {
            output.push(`**Audio**: ${inlineText(room.audioDeviceName)}`);
          }
          if (room.videoDeviceName) {
            output.push(`**Video**: ${inlineText(room.videoDeviceName)}`);
          }
          if (room.displayDeviceName) {
            output.push(`**Display**: ${inlineText(room.displayDeviceName)}`);
          }
          if (typeof room.isWheelChairAccessible === 'boolean') {
            output.push(
              `**Wheelchair Accessible**: ${room.isWheelChairAccessible ? 'Yes' : 'No'}`
            );
          }
        }

        output.push('');
      });
    }

    if (notes.length > 0) {
      output.push('', ...notes);
    }

    return {
      content: [
        {
          type: 'text',
          text: output.join('\n'),
        },
      ],
      _meta: meta,
    };
  } catch (error) {
    return graphFailureError(error, 'Error finding meeting rooms', {
      refused: 'room lookup',
      byStatus: { 429: roomNextStep(error) },
    });
  }
}

// Consolidated tool definitions (4 → 2, flag tools moved to email/update-email)
const advancedTools = [
  {
    name: 'access-shared-mailbox',
    description:
      "List emails or folders in a shared mailbox the signed-in user can access (read-only). Needs the server setting OUTLOOK_SHARED_MAILBOX (work/school only); while it is unset, every call is refused before any request to Microsoft Graph. Returns messages from `sharedMailbox` (alias `email`) and `folder` (default `inbox`) with ID, subject and sender. Standard and full add the received time in OUTLOOK_DEFAULT_TIMEZONE and a one-line preview (original in `_meta.messages[].bodyPreview`). `folder` takes a well-known name (inbox, sent, archive…), a custom/localised display name (e.g. `Archiv`), a nested path (e.g. `Inbox/Vendors/Acme`), or pass a raw `folderId`. `listFolders: true` enumerates the mailbox's folder tree (names, paths, IDs, counts). Needs the mailbox delegated to the signed-in user in Exchange (admin-configured). `count` sets the page size (default 25, max 50). `search-emails` with `sharedMailbox` searches and filters a shared mailbox.",
    ...toolMetadata('access-shared-mailbox', 'Shared Mailbox'),
    inputSchema: {
      type: 'object',
      properties: {
        sharedMailbox: {
          type: 'string',
          description: 'Email address of the shared mailbox (required)',
        },
        email: {
          type: 'string',
          description:
            'Alias for `sharedMailbox` (more intuitive name for the same value).',
        },
        folder: {
          type: 'string',
          description:
            'Folder to read from (default: inbox). Accepts a well-known name, a custom/localised display name, or a nested path like `Inbox/Subfolder`.',
        },
        folderId: {
          type: 'string',
          description:
            'Exact Graph folder ID to read from (e.g. from `listFolders`). Skips name resolution; takes precedence over `folder`.',
        },
        listFolders: {
          type: 'boolean',
          description:
            "Enumerate the shared mailbox's full folder tree (names, paths, IDs, item counts) in place of reading messages.",
        },
        count: {
          type: 'integer',
          description:
            'Whole number of emails, at least 1 (default 25). Values over 50 are cut to 50 with a note. Validated but ignored with listFolders.',
        },
        outputVerbosity: {
          type: 'string',
          enum: ['minimal', 'standard', 'full'],
          description:
            'For messages, minimal omits previews. Standard (default) shows up to 80 characters. Full shows up to 100 and lists IDs.',
        },
      },
      additionalProperties: false,
      required: [],
    },
    handler: handleAccessSharedMailbox,
  },
  {
    name: 'find-meeting-rooms',
    description:
      "List bookable meeting rooms in the user's Microsoft 365 organisation (read-only). Reads up to 10 pages from Graph `places` for names, addresses, buildings, floors, capacity and devices. This needs Place.Read.All, which the server doesn't request yet (#337). If Graph denies that permission before returning any rooms, the tool uses beta `findRooms` (User.Read, names and addresses only, first 100 rooms) and says so. A later page failure keeps rooms already read. `_meta.truncated` flags an incomplete list, including a fallback with a next page or at least 100 rooms. A 401 calls for sign-in and a 429 gives a wait time. A room's email address works as a `create-event` attendee with type `resource`. Filter by `query` (name or address), `building`, `floor` or minimum `capacity`. Only `query` applies to `findRooms` results. Personal Microsoft accounts (Outlook.com) get an error explaining that rooms require a work or school account. `outputVerbosity` controls field count.",
    ...toolMetadata('find-meeting-rooms', 'Meeting Rooms'),
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query (room name, email)',
        },
        building: {
          type: 'string',
          description: 'Filter by building name',
        },
        floor: {
          type: 'number',
          description: 'Filter by floor number',
        },
        capacity: {
          type: 'number',
          description: 'Minimum capacity required',
        },
        outputVerbosity: {
          type: 'string',
          enum: ['minimal', 'standard', 'full'],
          description: 'Output detail level (default: standard)',
        },
      },
      additionalProperties: false,
      required: [],
    },
    handler: handleFindMeetingRooms,
  },
];

module.exports = {
  advancedTools,
  handleAccessSharedMailbox,
  handleListSharedMailboxFolders,
  handleSetMessageFlag,
  handleClearMessageFlag,
  handleFindMeetingRooms,
};

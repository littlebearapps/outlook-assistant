/**
 * Draft email functionality
 *
 * Supports creating, updating, sending, and deleting drafts,
 * plus creating reply/reply-all/forward drafts from existing messages.
 */
const config = require('../config');
const { callGraphAPI } = require('../utils/graph-api');
const { currentCall } = require('../utils/cancellation');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const {
  checkRateLimit,
  peekRateLimit,
  releaseRateLimit,
  writeWithSlot,
  ALLOWLIST_NEXT_STEP,
  ALLOWLIST_CHECK_FAILED_STEP,
  checkRecipientAllowlist,
  findBlockedRecipients,
  getRecipientAllowlist,
  formatDryRunPreview,
} = require('../utils/safety');
const { handleGetMailTips } = require('./mail-tips');
const {
  addressNeededStep,
  formatRecipients,
  refuseEmptyLists,
  splitAddresses,
} = require('../utils/recipients');
const {
  codeSpan,
  formatDate,
  inlineText,
  shortAddress,
} = require('../utils/response-formatter');
const { joinNames, refuseUnusedFields } = require('./draft-fields');
const { BODY_FIELDS, planBody } = require('./quoted-thread');
const {
  SENDER_FIELDS,
  personIn,
  personLabel,
  samePerson,
  ownAccount,
  isOwn,
} = require('./sender');
const {
  bodyFormatOf,
  bodyFormatLabel,
  asHtml,
} = require('../utils/body-format');
const { toolError } = require('../utils/tool-error');
const {
  failureDetails,
  graphFailureError,
  uncertainWriteStep,
  ownError,
  acceptedUnconfirmed,
  usableId,
  missingIdError,
  failureReason,
  isStaleWrite,
  isUnknownMailbox,
  isCancelled,
  nothingWritten,
  sharedSendError,
  SEND_HINTS,
} = require('../utils/graph-failure');
const {
  resolveSendMailbox,
  sharedFrom,
  buildMailboxPrefix,
  buildSendMailboxPrefix,
} = require('../utils/mailbox');

/**
 * A 400 or 404 on a draft action: the draft or message ID is stale. IDs
 * belong to their mailbox, so the lookup names the shared one.
 * @param {string|null} sharedMailbox
 */
function draftIdNextStep(sharedMailbox) {
  return `The draft or message may have been sent, moved or deleted: find a current ID with \`search-emails\`${sharedMailboxArg(sharedMailbox)} (folder=drafts for a draft), then retry.`;
}

/**
 * A non-draft ID given to draft update/send/delete (#416): what to use
 * instead, by what the caller was after.
 * @param {string|null} sharedMailbox
 */
function notADraftNextStep(sharedMailbox) {
  const arg = sharedMailboxArg(sharedMailbox);
  return `To send a new message, use \`send-email\`${arg}. To reply to or forward this message, run \`draft\` with action=reply, reply-all or forward and its ID${arg}, then use the draft ID that returns. Find other drafts with \`search-emails\` with folder=drafts${arg}.`;
}

/**
 * A draft send may have gone through before a timeout or server error. A
 * shared send keeps its copy in the shared mailbox's Sent Items.
 * @param {string|null} sharedMailbox
 */
function draftSendRetryNextStep(sharedMailbox) {
  const where = sharedMailbox
    ? `folder=sent and sharedMailbox=${sharedMailbox}`
    : 'folder=sent';
  return `A timeout or server error can come after the draft was sent: check Sent Items (\`search-emails\` with ${where}) before retrying.`;
}

/** A retry after a lost answer can leave two drafts (#570). */
function checkCreatedDraft(sharedMailbox) {
  return `The draft may have been created all the same: look in ${draftsOf(sharedMailbox)} first, and repeat the call only if it isn't there.`;
}

/** The Graph field each recipient argument fills. */
const RECIPIENT_ARGS = {
  to: 'toRecipients',
  cc: 'ccRecipients',
  bcc: 'bccRecipients',
};
/** Graph fields holding a message's recipients. */
const RECIPIENT_FIELDS = Object.values(RECIPIENT_ARGS);

// An absent list says nothing about who is on it (#573).
function unreadLists(message, fields = RECIPIENT_FIELDS) {
  return fields.filter((field) => !Array.isArray(message?.[field]));
}

/** Check visible recipients even when another list is missing. */
function recipientsOf(message) {
  const unread = unreadLists(message);
  return RECIPIENT_FIELDS.filter((field) => !unread.includes(field)).flatMap(
    (field) => message[field]
  );
}

/**
 * The format of the body a call passes, or null when it passes none.
 * @param {{body?: string, bodyFormat?: 'text'|'html'}} args
 */
function draftBodyFormat({ body, bodyFormat }) {
  return body === undefined ? null : bodyFormatOf(body, bodyFormat);
}

/**
 * Refuse `bodyFormat` on a call where it would change nothing, rather than
 * let the caller think it did (#404).
 * @param {string} reason - What it applies to, and that the call has none
 * @param {string} nextStep
 */
function unusedBodyFormat(reason, nextStep) {
  return toolError(
    `bodyFormat applies only to ${reason}. Nothing was changed.`,
    { nextStep }
  );
}

/** Replies and forwards take one source of text to format (#608). */
function refuseReplyText({ body, comment, bodyFormat }) {
  if (comment && body) {
    return toolError('Cannot use both comment and body.', {
      nextStep:
        'Use comment for a short prepended note, or body for full HTML/text content.',
    });
  }
  if (!bodyFormat || body || comment) return null;
  return unusedBodyFormat(
    'body or comment, and this call has neither',
    'Leave bodyFormat out, or pass the text it is for.'
  );
}

/**
 * Build a message object from draft parameters
 * @param {object} args - Draft parameters
 * @param {{format: string}|null} bodyFormat - From `draftBodyFormat`
 * @param {{clear?: boolean}} [options] - clear: an empty recipient string
 *   empties that list (#511); otherwise it is left out
 * @returns {object} - Graph API message object
 */
function buildMessageObject(args, bodyFormat, { clear = false } = {}) {
  const { subject, body, importance } = args;
  const message = {};

  if (subject !== undefined) message.subject = subject;
  if (bodyFormat) {
    message.body = {
      contentType: bodyFormat.format,
      content: body,
    };
  }
  if (importance) message.importance = importance;

  for (const [name, field] of Object.entries(RECIPIENT_ARGS)) {
    const list = formatRecipients(args[name]);
    const given = args[name] !== undefined && args[name] !== null;
    if (list.length > 0 || (clear && given)) message[field] = list;
  }

  return message;
}

/** "Drafts", or "the Drafts of shared@…" for a shared mailbox. */
function draftsOf(sharedMailbox) {
  return sharedMailbox ? `the Drafts of ${sharedMailbox}` : 'Drafts';
}

/** " sharedMailbox=shared@…" for a follow-up call hint, or '' for your own. */
function sharedMailboxArg(sharedMailbox) {
  return sharedMailbox ? ` sharedMailbox=${sharedMailbox}` : '';
}

/**
 * Format a draft response with key details
 * @param {object} draft - Graph API message response
 * @param {string} actionLabel - Heading, e.g. "Draft created" or "Reply draft created"
 * @param {{format: string, guessed: boolean}|null} bodyFormat - The format of
 *   the body the call passed, if any
 * @param {{cleared?: string[], note?: string}} [extra] - cleared: recipient
 *   fields the call emptied; note: a line about the old body
 * @returns {object} - MCP response
 */
function formatDraftResponse(
  draft,
  actionLabel,
  bodyFormat,
  { cleared = [], note = '' } = {}
) {
  let text = `${actionLabel}.\n\n`;
  text += `**ID**: ${codeSpan(draft.id)}\n`;
  if (draft.subject) text += `**Subject**: ${inlineText(draft.subject)}\n`;
  const unread = unreadLists(draft);
  for (const [name, field] of Object.entries(RECIPIENT_ARGS)) {
    const list = unread.includes(field)
      ? ''
      : inlineText(draft[field].map(shortAddress).filter(Boolean).join(', '));
    const shown = list || (cleared.includes(field) ? 'none (cleared)' : '');
    const label = name.charAt(0).toUpperCase() + name.slice(1);
    if (shown) text += `**${label}**: ${shown}\n`;
  }
  if (draft.importance && draft.importance !== 'normal') {
    text += `**Importance**: ${draft.importance}\n`;
  }
  if (bodyFormat) {
    text += `**Body format**: ${bodyFormatLabel(bodyFormat)}\n`;
  }
  text += note;
  if (draft.lastModifiedDateTime) {
    text += `**Modified**: ${formatDate(draft.lastModifiedDateTime)}\n`;
  }
  if (draft.hasAttachments) text += `**Attachments**: yes\n`;

  return {
    content: [{ type: 'text', text }],
    _meta: { draftId: draft.id },
  };
}

/**
 * Raised when update/send/delete is pointed at something that is not an
 * unsent draft. Carries the user-facing message; handleError turns it into
 * a tool error without the generic "Error ..." prefix.
 */
class DraftGuardError extends Error {
  /**
   * @param {string} message - What was refused, shown as it is
   * @param {string} nextStep - What to do instead (#416)
   */
  constructor(message, nextStep) {
    super(message);
    this.nextStep = nextStep;
  }
}

/**
 * For a draft that wasn't found: it may be in another mailbox. Only with
 * shared sending on; otherwise the parameter it names would be refused.
 */
function draftMailboxHint() {
  return config.SHARED_MAILBOX_MODE === 'send'
    ? ' IDs belong to their mailbox: pass the `sharedMailbox` the draft was created in, or leave it out for your own drafts.'
    : '';
}

// Re-checks borrow the write’s slot, one GET at a time (#572).
function checkGet(accessToken, path, query, recheck) {
  const args = [accessToken, 'GET', path, null, query];
  return recheck ? callGraphAPI(...args, {}, recheck) : callGraphAPI(...args);
}

/**
 * Refuse to mutate anything that is not an unsent draft. Graph's PATCH,
 * DELETE and /send accept any message id, so without this check a received
 * or sent message could be edited, deleted or re-sent (#246).
 * @param {string} accessToken - Graph access token
 * @param {string} prefix - Mailbox prefix: `me` or `users/{mailbox}`
 * @param {string} id - Message id the caller passed as the draft id
 * @param {string} action - The draft action being guarded (for the message)
 * @param {string[]} [extraFields] - Further fields to fetch in the same GET
 * @param {object} [recheck] - GET options supplied by beforeRetry
 * @returns {Promise<object>} The draft, with id, isDraft, subject and extraFields
 * @throws {DraftGuardError} If the id is not a draft or does not exist
 */
async function assertIsDraft(
  accessToken,
  prefix,
  id,
  action,
  extraFields = [],
  recheck
) {
  const sharedMailbox = prefix === 'me' ? null : prefix.slice('users/'.length);
  let message;
  try {
    message = await checkGet(
      accessToken,
      `${prefix}/messages/${idSegment(id)}`,
      {
        $select: ['id', 'isDraft', 'subject', ...extraFields].join(','),
      },
      recheck
    );
  } catch (error) {
    // Nothing was learned about the draft (#499)
    if (isUnknownMailbox(error, sharedMailbox)) throw error;
    // By the Graph status and code, never by text in the message (#408).
    const { status, code } = failureDetails(error);
    if (status === 404 || code === 'ErrorItemNotFound') {
      throw new DraftGuardError(
        `Draft not found: \`${id}\`. It may already have been sent or deleted, or the ID is wrong.${draftMailboxHint()}`,
        draftIdNextStep(sharedMailbox)
      );
    }
    throw error;
  }

  if (recheck && typeof message?.isDraft !== 'boolean') {
    throw ownError('Microsoft Graph did not return isDraft', {
      nextStep: draftIdNextStep(sharedMailbox),
    });
  }
  if (message?.isDraft !== true) {
    const subject = message?.subject
      ? ` ("${inlineText(message.subject)}")`
      : '';
    const refusal = new DraftGuardError(
      `Message \`${id}\`${subject} is not a draft, so draft action=${action} refused it and nothing was changed. update/send/delete only act on unsent drafts.`,
      notADraftNextStep(sharedMailbox)
    );
    refusal.notDraft = true;
    throw refusal;
  }
  return message;
}

/**
 * Whether a shared draft's `from` is the mailbox the call names. Graph
 * stores the mailbox's primary address in `from`, so a caller who named it
 * by an alias gets a different string: then the draft is looked up through
 * `from` itself, which only finds it when both name the same mailbox (IDs
 * belong to their mailbox).
 * @param {object} lookups - Sender lookups for this send only
 * @param {string|undefined} from - The draft's stored From address
 * @param {string} sharedMailbox - The mailbox the call names
 * @param {string} id - The draft's ID
 * @returns {Promise<boolean>}
 * @throws If the look-up fails for another reason (an outage, throttling)
 */
async function isFromMailbox(lookups, from, sharedMailbox, id) {
  if (!from) return false;
  if (from.toLowerCase() === sharedMailbox.toLowerCase()) return true;
  let prefix;
  try {
    prefix = buildMailboxPrefix(from);
  } catch {
    return false;
  }
  if (prefix === 'me') return false;
  if (lookups.aliases.has(prefix)) return true;
  try {
    await lookups.get(`${prefix}/messages/${idSegment(id)}`, { $select: 'id' });
    lookups.aliases.add(prefix);
    return true;
  } catch (error) {
    const { status } = failureDetails(error);
    if ([400, 403, 404].includes(status)) return false;
    throw error;
  }
}

/**
 * Draft handler — routes to action-specific logic
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleDraft(args) {
  const { action } = args;

  if (!action) {
    return toolError(
      "Action is required. Use 'create', 'update', 'send', 'delete', 'reply', 'reply-all', or 'forward'."
    );
  }

  // Refused before any request, dry runs included, while the opt-in is off.
  let mailbox;
  try {
    mailbox = resolveSendMailbox(args);
  } catch (error) {
    return toolError(`Nothing was changed: ${error.message}`, {
      nextStep: error.nextStep,
    });
  }

  const unusedError = refuseUnusedFields(args);
  if (unusedError) return unusedError;

  // The source message and a saved draft need different lookups (#608).
  const draft = ['update', 'send', 'delete'].includes(action);
  if (
    !args.id &&
    (draft || ['reply', 'reply-all', 'forward'].includes(action))
  ) {
    const folder = draft ? ' with folder=drafts' : '';
    return toolError(
      `${draft ? 'Draft' : 'Message'} ID (id) is required for ${action}.`,
      {
        nextStep: `Find it with \`search-emails\`${folder}${sharedMailboxArg(mailbox.sharedMailbox)} and pass its ID as \`id\`.`,
      }
    );
  }

  switch (action) {
    case 'create':
      return handleCreateDraft(args, mailbox);
    case 'update':
      return handleUpdateDraft(args, mailbox);
    case 'send':
      return handleSendDraft(args, mailbox);
    case 'delete':
      return handleDeleteDraft(args, mailbox);
    case 'reply':
      return handleReplyDraft(args, mailbox, 'createReply');
    case 'reply-all':
      return handleReplyDraft(args, mailbox, 'createReplyAll');
    case 'forward':
      return handleForwardDraft(args, mailbox);
    default:
      return toolError(
        `Invalid action '${action}'. Use 'create', 'update', 'send', 'delete', 'reply', 'reply-all', or 'forward'.`
      );
  }
}

/**
 * Create a new draft
 */
async function handleCreateDraft(args, { prefix, sharedMailbox }) {
  const { dryRun = false, checkRecipients: doCheckRecipients = false } = args;
  const emptyList = refuseEmptyLists(args);
  if (emptyList) return emptyList;
  const bodyFormat = draftBodyFormat(args);
  if (args.bodyFormat && !bodyFormat) {
    return unusedBodyFormat(
      'body, and this draft has no body',
      'Leave bodyFormat out, or pass the body it is for.'
    );
  }
  const message = buildMessageObject(args, bodyFormat);
  if (sharedMailbox) message.from = sharedFrom(sharedMailbox);

  // Check recipient allowlist if recipients specified
  const allRecipients = recipientsOf(message);
  if (allRecipients.length > 0) {
    const allowlistError = checkRecipientAllowlist(allRecipients);
    if (allowlistError) return allowlistError;
  }

  // A blocked or used-up limit refuses before sign-in or any Graph request,
  // the recipient check included (#433); dry runs still preview.
  if (!dryRun) {
    const limitError = peekRateLimit('draft');
    if (limitError) return limitError;
  }

  // Pre-save recipient validation via mail-tips. The tips are returned
  // with the result, never added to the draft payload (#272).
  let tipsResult = null;
  if (doCheckRecipients && allRecipients.length > 0) {
    const allAddresses = allRecipients.map((r) => r.emailAddress.address);
    tipsResult = await handleGetMailTips(
      { recipients: allAddresses },
      { prefix, sharedMailbox }
    );
    const tipsText = tipsResult.content[0]?.text || '';

    // As a shared mailbox, a failed check saves nothing, and a dry run
    // reports it as an error too. Your own draft is saved with the failed
    // check in the result: nothing is sent, and the shared-mailbox feature
    // must not change it.
    if (tipsResult.isError && sharedMailbox) {
      return toolError(
        `Draft not saved: the recipient check failed.\n\n${tipsText}`,
        tipsText.includes('Next step:')
          ? {}
          : {
              nextStep: `Retry the call, or call draft action=create${sharedMailboxArg(sharedMailbox)} without checkRecipients to save it without the check.`,
            }
      );
    }

    if (dryRun) {
      const preview = formatDryRunPreview(
        { message, isDraft: true },
        bodyFormat
      );
      return {
        content: [
          {
            type: 'text',
            text: `${tipsText}\n\n---\n\n${preview.content[0].text.replace(
              'Email NOT sent',
              'Draft NOT saved'
            )}`,
          },
        ],
        _meta: { mailTips: tipsResult._meta },
      };
    }
  }

  // Dry-run mode: preview without saving
  if (dryRun) {
    const preview = formatDryRunPreview({ message, isDraft: true }, bodyFormat);
    return {
      content: [
        {
          type: 'text',
          text: preview.content[0].text.replace(
            'Email NOT sent',
            'Draft NOT saved'
          ),
        },
      ],
    };
  }

  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();

    const rateLimitError = checkRateLimit('draft');
    if (rateLimitError) return rateLimitError;

    uncertainNextStep = checkCreatedDraft(sharedMailbox);
    const draft = await writeWithSlot('draft', () =>
      callGraphAPI(accessToken, 'POST', `${prefix}/messages`, message)
    );
    const missing = missingIdError(draft, 'a draft', uncertainNextStep);
    if (missing) return missing;
    const response = formatDraftResponse(draft, 'Draft created', bodyFormat);
    if (tipsResult) {
      response.content[0].text += `\n---\n\n${tipsResult.content[0]?.text || ''}`;
      response._meta.mailTips = tipsResult._meta;
    }
    return response;
  } catch (error) {
    return handleError('creating draft', error, {
      takesId: false,
      sharedMailbox,
      uncertainNextStep,
    });
  }
}

/**
 * Update an existing draft
 */
async function handleUpdateDraft(args, { prefix, sharedMailbox }) {
  const { id } = args;

  const emptyList = refuseEmptyLists(args, { canClear: true });
  if (emptyList) return emptyList;

  const bodyFormat = draftBodyFormat(args);
  if (args.bodyFormat && !bodyFormat) {
    return unusedBodyFormat(
      'body, and this update has no body',
      'Pass the full new body with bodyFormat to change the format of the draft, or leave bodyFormat out.'
    );
  }
  const replaceThread = args.replaceThread === true;
  if (replaceThread && !bodyFormat) {
    return toolError(
      'replaceThread applies only to body, and this update has no body. Nothing was changed.',
      { nextStep: 'Pass the new body with it, or leave replaceThread out.' }
    );
  }

  const message = buildMessageObject(args, bodyFormat, { clear: true });
  // An update as a shared mailbox also sets From back to it, so a draft
  // refused on send for its From can be fixed here.
  if (sharedMailbox) message.from = sharedFrom(sharedMailbox);

  // An empty PATCH would report a change that never happened (#511)
  if (Object.keys(message).length === 0) {
    return toolError('The update has nothing to change, so nothing was sent.', {
      nextStep:
        'Pass at least one of to, cc, bcc, subject, body or importance. An empty string clears to, cc or bcc.',
    });
  }

  // Check recipient allowlist if recipients changed
  const allRecipients = recipientsOf(message);
  if (allRecipients.length > 0) {
    const allowlistError = checkRecipientAllowlist(allRecipients);
    if (allowlistError) return allowlistError;
  }

  // A blocked or used-up limit refuses before sign-in or any Graph request
  // (#433); the slot itself is taken right before the write (#431).
  const limitError = peekRateLimit('draft');
  if (limitError) return limitError;

  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();
    // Refusals must not consume a rate-limit slot, so check before counting
    const keepThread = Boolean(bodyFormat) && !replaceThread;
    let ifUnchanged = [];
    const current = await assertIsDraft(
      accessToken,
      prefix,
      id,
      'update',
      keepThread ? BODY_FIELDS : []
    );

    // The quoted thread of a reply or forward is part of its body (#507)
    let note = replaceThread
      ? '**Quoted thread**: not kept (replaceThread)\n'
      : '';
    if (keepThread) {
      const plan = planBody(current, args.body, bodyFormat);
      if (plan.problem) {
        return toolError(
          `Draft not updated: ${plan.problem}. Nothing was changed.`,
          { nextStep: plan.nextStep }
        );
      }
      message.body = plan.body;
      // The thread sent back is the one just read: never over a newer edit
      const etag = current['@odata.etag'];
      if (etag) ifUnchanged = [{}, { 'If-Match': etag }];
      else if (plan.keepsThread) {
        return toolError(
          "Draft not updated: Microsoft Graph gave no version for it, so a newer edit to its quoted thread couldn't be ruled out. Nothing was changed.",
          {
            nextStep:
              'Try again, or edit the draft in Outlook. replaceThread: true replaces the whole body, thread included: ask the user first.',
          }
        );
      }
      ({ note } = plan);
    }

    const rateLimitError = checkRateLimit('draft');
    if (rateLimitError) return rateLimitError;

    uncertainNextStep = `The draft fields may have been set. Check the draft with \`read-email\` using the same id${sharedMailboxArg(sharedMailbox)} or in Outlook before changing it again.`;
    const draft = await writeWithSlot('draft', () =>
      callGraphAPI(
        accessToken,
        'PATCH',
        `${prefix}/messages/${idSegment(id)}`,
        message,
        ...ifUnchanged
      )
    );
    // The PATCH succeeded even if its answer was incomplete (#573).
    if (!usableId(draft)) {
      const draftId = usableId(current) || id;
      return acceptedUnconfirmed(null, 'Draft update', {
        details: `${note}**ID**: ${codeSpan(draftId)}`,
        warning: 'Microsoft Graph returned no draft ID with the update.',
        nextStep: `Check the draft with \`read-email\` using this ID${sharedMailboxArg(sharedMailbox)} or in Outlook before changing it again.`,
        meta: { draftId },
      });
    }
    return formatDraftResponse(draft, 'Draft updated', bodyFormat, {
      cleared: RECIPIENT_FIELDS.filter((f) => message[f]?.length === 0),
      note,
    });
  } catch (error) {
    if (isStaleWrite(error)) {
      return toolError(
        'Draft not updated: it was changed somewhere else at the same moment, so nothing was changed here.',
        {
          nextStep:
            'Read the draft again to see that change, then repeat the update if it is still wanted.',
        }
      );
    }
    return handleError('updating draft', error, {
      sharedMailbox,
      uncertainNextStep,
    });
  }
}

/**
 * Refuse a draft that would go out as someone the call doesn't name (#422,
 * #476): from your own Drafts, anyone but the signed-in account; as a shared
 * mailbox, a From that isn't that mailbox, or a Sender that is neither it nor
 * you (you is Send on Behalf). A missing From or Sender on your own draft is
 * you, so it needs no look-up.
 *
 * If your own address can't be read, a draft that names someone is not sent:
 * nothing shows it is you, and a send can't be taken back.
 * @param {string} accessToken
 * @param {object} draft - The draft, with its SENDER_FIELDS
 * @param {string|null} sharedMailbox
 * @param {string} id - The draft's ID
 * @param {object} lookups - Sender lookups for this send only
 * @returns {Promise<object|null>} The refusal, or null to send
 * @throws If the From look-up of a shared draft fails
 */
async function refuseOtherSender(
  accessToken,
  draft,
  sharedMailbox,
  id,
  lookups
) {
  const from = personIn(draft.from);
  const sender = personIn(draft.sender);
  const unchanged = `The draft is unchanged and still in ${draftsOf(sharedMailbox)}.`;

  // A shared draft whose From was changed (in Outlook, say) would go out as
  // someone else while the call names this mailbox (#422).
  if (
    sharedMailbox &&
    !(await isFromMailbox(lookups, from?.address, sharedMailbox, id))
  ) {
    return toolError(
      `Draft not sent: it is from ${from ? personLabel(from) : 'no one'}, not ${sharedMailbox}, the mailbox this call sends as. ${unchanged}`,
      {
        nextStep: `Show this to the user. To send it as ${sharedMailbox}, set its From with draft action=update${sharedMailboxArg(sharedMailbox)} id=${id}, then send again; otherwise change it in Outlook.`,
      }
    );
  }

  const toCheck = sharedMailbox
    ? [['Sender', sender]].filter(
        ([, person]) =>
          person &&
          !samePerson(person, from) &&
          !samePerson(person, { address: sharedMailbox, name: '' })
      )
    : [
        ['From', from],
        ['Sender', sender],
      ].filter(([, person]) => person);
  if (toCheck.length === 0) return null;

  const names = toCheck
    .map(([field, person]) => `its ${field} is ${personLabel(person)}`)
    .join(' and ');
  const unknown = `Draft not sent: ${names}, and your own address could not be read to compare`;
  try {
    lookups.account ??= await ownAccount(accessToken, lookups.get);
  } catch (error) {
    if (lookups.recheck) throw error;
    return graphFailureError(error, unknown, {
      refused: `check of whether the draft is yours (${names}), so the draft was not sent`,
    });
  }
  const { account } = lookups;
  if (!account.personal && account.addresses.size === 0) {
    return toolError(`${unknown}. ${unchanged}`, {
      nextStep:
        'Run `auth` with action=about to check the signed-in account, then retry; or send the draft from Outlook.',
    });
  }

  const other = toCheck.find(([, person]) => !isOwn(person, account));
  if (!other) return null;
  const [field, person] = other;
  const who = personLabel(person);
  return toolError(
    `Draft not sent: its ${field} is ${who}, which is not ${sharedMailbox ? `${sharedMailbox} or ` : ''}an address of the signed-in account, so it would not go out as the user expects. ${unchanged}`,
    {
      nextStep: `Show this to the user and let them decide. To send it as ${sharedMailbox || 'themselves'}, they can change the ${field} in Outlook, or you can create a new draft with the same content.${createAsHint(person, sharedMailbox)}`,
    }
  );
}

/**
 * How to send as the mailbox an own draft names, when this server is set up
 * to send as it; otherwise '' (the call would be refused).
 */
function createAsHint({ address }, sharedMailbox) {
  if (sharedMailbox) return '';
  try {
    if (buildSendMailboxPrefix(address) === 'me') return '';
  } catch {
    return '';
  }
  return ` To send it as ${address}, create it there with draft action=create sharedMailbox=${address}.`;
}

/**
 * Who a sent draft went out as, from its From and Sender, for the result. A
 * Sender with another address is shown even if its name matches the From.
 */
function sentAs(draft) {
  const from = personIn(draft.from);
  const sender = personIn(draft.sender);
  const main = from || sender;
  if (!main) return 'your own account';
  return sender && sender.address.toLowerCase() !== main.address.toLowerCase()
    ? `${personLabel(main)} (sender: ${personLabel(sender)})`
    : personLabel(main);
}

/**
 * What a send did to the draft's ID (#574). Only an ID Graph returned while
 * immutable IDs are on is known to be immutable; the caller's may have been
 * saved before the setting was.
 * @param {string} id - The ID the caller passed
 * @param {string|null} returnedId - The ID the draft's look-up returned
 * @param {string|null} sharedMailbox
 */
function sentIdNote(id, returnedId, sharedMailbox) {
  const sentItems = sharedMailbox
    ? `the Sent Items of ${sharedMailbox}`
    : 'Sent Items';
  if (!config.USE_IMMUTABLE_IDS) {
    return `The draft ID \`${id}\` is no longer valid — the message has been moved to ${sentItems} with a new ID.`;
  }
  return returnedId
    ? `With immutable IDs enabled, \`${returnedId}\` should find the message in ${sentItems} once it has been sent; indexing can take a moment.`
    : `The draft ID \`${id}\` may no longer work. If it doesn't, look for the message in ${sentItems}.`;
}

function refuseSendRecipients(draft, sharedMailbox) {
  if (!getRecipientAllowlist()) return null;

  const unchanged = `The draft is unchanged and still in ${draftsOf(sharedMailbox)}.`;
  const unread = unreadLists(draft);
  const missing = unread.length
    ? `${argumentNames(unread)} could not be read to check against OUTLOOK_ALLOWED_RECIPIENTS. `
    : '';
  const blocked = findBlockedRecipients(recipientsOf(draft));
  if (blocked) {
    return toolError(
      `Draft not sent: it is addressed to ${inlineText(blocked.blocked.join(', '))}, which OUTLOOK_ALLOWED_RECIPIENTS does not allow (allowed recipients/domains: ${blocked.allowed.join(', ')}). ${missing}${unchanged}`,
      {
        nextStep: `${ALLOWLIST_NEXT_STEP} The user can choose to remove those recipients from the draft (draft action=update${sharedMailboxArg(sharedMailbox)}, with an empty string to clear a list).`,
      }
    );
  }
  if (missing) {
    return toolError(`Draft not sent: ${missing}${unchanged}`, {
      nextStep: ALLOWLIST_CHECK_FAILED_STEP,
    });
  }
  return null;
}

// Read the recipients last, even if a changed From needs a new lookup (#572).
async function readForSend(accessToken, prefix, id, sharedMailbox, lookups) {
  for (let pass = 0; pass < 3; pass++) {
    const draft = await assertIsDraft(
      accessToken,
      prefix,
      id,
      'send',
      [...RECIPIENT_FIELDS, ...SENDER_FIELDS],
      lookups.recheck
    );
    let lookedUp = false;
    lookups.get = (path, query) => {
      lookedUp = true;
      return checkGet(accessToken, path, query, lookups.recheck);
    };
    const error =
      refuseSendRecipients(draft, sharedMailbox) ||
      (await refuseOtherSender(accessToken, draft, sharedMailbox, id, lookups));
    if (error || !lookedUp) return { draft, error };
  }
  return {
    error: toolError('Draft not sent. The draft keeps changing.', {
      nextStep:
        'Wait until editing has finished, then review the draft before sending it.',
    }),
  };
}

const GONE_AFTER_DELETE =
  'The draft is gone, most likely deleted on the first attempt.';

// Only DELETE retries after a server error. A missing draft then has a
// different meaning from a failed read or a message that was sent (#572).
function recheckError(error, sharedMailbox, checkDelete) {
  if (error.refusal) return error.refusal;
  const uncertain = checkDelete && error.afterServerError;
  if (error instanceof DraftGuardError) {
    if (uncertain && !error.notDraft) {
      return toolError(GONE_AFTER_DELETE, {
        nextStep: `If unsure, check ${draftsOf(sharedMailbox)} in Outlook.`,
      });
    }
    return toolError(error.message, { nextStep: error.nextStep });
  }
  const reason = isCancelled(error) ? 'call cancelled' : failureReason(error);
  if (uncertain) {
    return toolError(
      `The draft could not be checked again before the retry (${reason}). It may have been deleted on the first attempt.`,
      {
        nextStep: uncertainWriteStep(error, checkDelete, sharedMailbox),
      }
    );
  }
  const action = checkDelete ? 'deleted' : 'sent';
  const check = `Check the draft in ${draftsOf(sharedMailbox)} before trying again.`;
  return toolError(
    `Draft not ${action}: it could not be checked again (${reason}). This call ${action} nothing.`,
    {
      nextStep: uncertainWriteStep(error, check, sharedMailbox),
    }
  );
}

// Slow re-checks can outlast the MCP client and lead to a duplicate send (#572).
const SEND_RETRY_LIMIT_MS = 30_000;

/**
 * Send an existing draft
 */
async function handleSendDraft(args, { prefix, sharedMailbox }) {
  const { id } = args;

  // A blocked or used-up limit refuses before sign-in or any Graph request
  // (#433); the slot itself is taken right before the write (#431).
  const limitError = peekRateLimit('send-email');
  if (limitError) return limitError;

  // Only a failure of the send POST itself may have sent the draft; a failed
  // lookup or check before it gets the ordinary retry step.
  let uncertainNextStep;
  const lookups = { aliases: new Set() };
  try {
    const accessToken = await ensureAuthenticated();
    const check = () =>
      readForSend(accessToken, prefix, id, sharedMailbox, lookups);
    let checked = await check();
    if (checked.error) return checked.error;

    // Rate limit via send-email counter (shares limit with direct sends)
    const rateLimitError = checkRateLimit('send-email');
    if (rateLimitError) return rateLimitError;

    const queuedAt = performance.now();
    const beforeRetry = async (getOptions) => {
      lookups.recheck = getOptions;
      checked = await check();
      let refusal = checked.error;
      if (!refusal && performance.now() - queuedAt > SEND_RETRY_LIMIT_MS) {
        refusal = toolError(
          `Draft not sent: waiting and checking the draft again took too long. The draft is unchanged and still in ${draftsOf(sharedMailbox)}.`,
          { nextStep: 'Wait a minute, then send it again.' }
        );
      }
      if (refusal) {
        throw Object.assign(new Error('Draft send refused'), { refusal });
      }
    };

    uncertainNextStep = draftSendRetryNextStep(sharedMailbox);
    await writeWithSlot('send-email', () =>
      callGraphAPI(
        accessToken,
        'POST',
        `${prefix}/messages/${idSegment(id)}/send`,
        null,
        {},
        {},
        { beforeRetry, freshForMs: 1000 }
      )
    );
    const { draft } = checked;
    const idNote = sentIdNote(id, usableId(draft), sharedMailbox);
    return {
      content: [
        {
          type: 'text',
          text: `Draft sent successfully.\n\n**From**: ${sentAs(draft)}\n\n**Note**: ${idNote}`,
        },
      ],
    };
  } catch (error) {
    if (error.retryStopped) return recheckError(error, sharedMailbox);
    return handleError('sending draft', error, {
      sharedMailbox,
      uncertainNextStep,
    });
  }
}

// A refused reply must still be removed if the check fails or the call
// was cancelled. A confirmed non-draft must never be removed (#506, #572).
function deleteDraft(accessToken, prefix, id, discard = false) {
  const beforeRetry = async (getOptions) => {
    if (discard && currentCall()?.cancelled) return;
    try {
      await assertIsDraft(accessToken, prefix, id, 'delete', [], getOptions);
    } catch (error) {
      if (!discard || error instanceof DraftGuardError) throw error;
    }
  };
  return callGraphAPI(
    accessToken,
    'DELETE',
    `${prefix}/messages/${idSegment(id)}`,
    null,
    {},
    {},
    { beforeRetry }
  );
}

async function handleDeleteDraft(args, { prefix, sharedMailbox }) {
  const { id } = args;

  const check = `Check ${draftsOf(sharedMailbox)} with \`search-emails\` using folder=drafts${sharedMailboxArg(sharedMailbox)} before trying again.`;
  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();
    await assertIsDraft(accessToken, prefix, id, 'delete');
    uncertainNextStep = `The draft may have been deleted. ${check}`;
    await deleteDraft(accessToken, prefix, id);
    return {
      content: [
        {
          type: 'text',
          text: `Draft \`${id}\` deleted. It skips Deleted Items and goes to Recoverable Items, where Outlook's "Recover deleted items" can restore it for a limited time, depending on your account.`,
        },
      ],
    };
  } catch (error) {
    if (error.retryStopped) {
      return recheckError(error, sharedMailbox, check);
    }
    return handleError('deleting draft', error, {
      sharedMailbox,
      uncertainNextStep,
    });
  }
}

// Only the user can choose different recipients for a reply (#608).
function replyAllowlistStep(sharedMailbox) {
  const where = sharedMailbox
    ? `, both with sharedMailbox=${sharedMailbox}`
    : '';
  return `${ALLOWLIST_NEXT_STEP} The user can choose to contact only allowed recipients (draft action=reply just to the sender if allowed, or draft action=create addressed to them${where}).`;
}

/**
 * Create a reply or reply-all draft from an existing message
 */
async function handleReplyDraft(args, { prefix, sharedMailbox }, endpoint) {
  const { id, body, comment } = args;

  const emptyList = refuseEmptyLists(args);
  if (emptyList) return emptyList;

  const textError = refuseReplyText(args);
  if (textError) return textError;
  const text = comment || body;
  const bodyFormat = text ? bodyFormatOf(text, args.bodyFormat) : null;

  const extras = newDraftFields(args);
  const allowlistError = checkRecipientAllowlist(
    recipientsOf(extras),
    replyAllowlistStep(sharedMailbox)
  );
  if (allowlistError) return allowlistError;

  const requestBody = {};
  if (comment) {
    requestBody.comment = asHtml(comment, bodyFormat);
  } else if (body) {
    requestBody.message = {
      body: {
        contentType: bodyFormat.format,
        content: body,
      },
    };
  }
  // Graph refuses `comment` together with message.body, not with other fields.
  if (sharedMailbox) {
    requestBody.message = {
      ...requestBody.message,
      from: sharedFrom(sharedMailbox),
    };
  }

  const actionName = endpoint === 'createReplyAll' ? 'reply-all' : 'reply';

  // Refuse before sign-in, but take the slot only once signed in (#431)
  const limitError = peekRateLimit('draft');
  if (limitError) return limitError;

  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();

    // Taken before the draft is created, and given back only when nothing is
    // definitely left behind (#299): Graph rejected the create with a 4xx, or
    // the allowlist refused the reply and its draft was deleted again. A
    // timeout, 5xx or failed delete may leave a draft, so the slot stays used.
    const rateLimitError = checkRateLimit('draft');
    if (rateLimitError) return rateLimitError;

    uncertainNextStep = checkCreatedDraft(sharedMailbox);
    const draft = await writeWithSlot('draft', () =>
      callGraphAPI(
        accessToken,
        'POST',
        `${prefix}/messages/${idSegment(id)}/${endpoint}`,
        Object.keys(requestBody).length > 0 ? requestBody : null
      )
    );

    const finished = await finishNewDraft(
      accessToken,
      { prefix, sharedMailbox },
      draft,
      { actionName, extras, filledIn: true }
    );
    return formatNewDraft(
      finished,
      `${actionName.charAt(0).toUpperCase()}${actionName.slice(1)} draft created`,
      bodyFormat,
      sharedMailbox
    );
  } catch (error) {
    return handleError(`creating ${actionName} draft`, error, {
      uncertainNextStep,
      sharedMailbox,
    });
  }
}

/**
 * The fields of a reply or forward set once its draft exists (#505): what
 * Graph does with them while creating one isn't documented. A blank one counts
 * as left out, so what Outlook filled in stays.
 * @param {object} args
 * @returns {object} Graph message fields
 */
function newDraftFields({ to, cc, bcc, subject, importance }) {
  const given = subject?.trim() ? subject : undefined;
  return buildMessageObject({ to, cc, bcc, subject: given, importance }, null);
}

/** Argument names of Graph message fields, for messages. */
function argumentNames(fields) {
  const args = Object.fromEntries(
    Object.entries(RECIPIENT_ARGS).map(([name, field]) => [field, name])
  );
  return joinNames(fields.map((field) => args[field] || field));
}

function fieldNames(message) {
  return argumentNames(Object.keys(message));
}

/** A recipient list with more people added, each address once. */
function addRecipients(list, added) {
  const key = (r) => r.emailAddress?.address?.toLowerCase();
  const result = [...list];
  for (const person of added) {
    if (!result.some((r) => key(r) === key(person))) result.push(person);
  }
  return result;
}

/**
 * Whether a 404 is about a draft this call created. One about the mailbox it
 * was just created in (#499) says nothing about the draft.
 */
function isDraftMissing(error, sharedMailbox) {
  return (
    failureDetails(error).status === 404 &&
    !isUnknownMailbox(error, sharedMailbox)
  );
}

// Keep the last known lists for display, never to fill gaps in a check (#573).
function mergeDraft(known, answer) {
  const result = { ...known, ...answer, id: usableId(answer) || known.id };
  for (const field of unreadLists(answer)) result[field] = known[field];
  return result;
}

function formatNewDraft(finished, label, bodyFormat, sharedMailbox) {
  if (finished.error) return finished.error;
  const { draft, unconfirmed } = finished;
  const result = formatDraftResponse(draft, label, bodyFormat);
  if (!unconfirmed?.length) return result;
  return acceptedUnconfirmed(null, 'Draft update', {
    details: result.content[0].text.trimEnd(),
    warning: `Microsoft Graph did not confirm ${argumentNames(unconfirmed)}.`,
    nextStep: `Check the draft with \`read-email\` using this ID${sharedMailboxArg(sharedMailbox)} or in Outlook before sending it.`,
    meta: result._meta,
  });
}

/**
 * Finish a reply or forward draft Graph has just created: check everyone on
 * it against the recipient allowlist, then set the fields the call gave. A
 * draft the allowlist refuses is deleted. One whose fields can't be set is
 * kept and reported (`unfinishedDraft`): someone may be editing it by now, and
 * a delete can't be held to the version created.
 *
 * Graph fills in a reply's recipients from the original message, so they can
 * only be checked, and added to, once the draft exists. The PATCH then sends
 * each whole list, because a PATCH replaces it.
 * @param {string} accessToken
 * @param {{prefix: string, sharedMailbox: string|null}} mailbox - The
 *   mailbox the draft was created in
 * @param {object} draft - The draft Graph returned
 * @param {object} options
 * @param {string} options.actionName - 'reply', 'reply-all' or 'forward'
 * @param {object} options.extras - From `newDraftFields`, already checked
 *   against the allowlist
 * @param {boolean} options.filledIn - Graph chose the recipients
 * @returns {Promise<{draft: object, unconfirmed?: string[]}|{error: object}>}
 */
async function finishNewDraft(
  accessToken,
  { prefix, sharedMailbox },
  draft,
  { actionName, extras, filledIn }
) {
  const noId = missingIdError(
    draft,
    'a draft',
    checkCreatedDraft(sharedMailbox)
  );
  if (noId) return { error: noId };
  const discard = (reason, nextStep) =>
    discardDraft(accessToken, { prefix, sharedMailbox }, draft, {
      reason,
      nextStep,
    });
  const unfinished = (reason, names = fieldNames(extras)) => ({
    error: unfinishedDraft(known, { actionName, names, reason, sharedMailbox }),
  });
  // Moving a draft changes its ID, so there is nothing to update by this one
  const missing = (names = fieldNames(extras)) => ({
    error: toolError(
      `The ${actionName} draft was created, but was not found when ${names} should have been set on it: it may have been moved or deleted since.`,
      {
        nextStep: `${draftIdNextStep(sharedMailbox)} Repeat the ${actionName} only if the draft is gone, or there will be two.`,
      }
    ),
  });
  const path = () => `${prefix}/messages/${idSegment(draft.id)}`;
  const changes = { ...extras };

  let known = draft;
  let etag = draft['@odata.etag'];
  if (filledIn) {
    const allowlist = getRecipientAllowlist();
    const additions = RECIPIENT_FIELDS.filter((field) => extras[field]);
    const needed = allowlist ? RECIPIENT_FIELDS : additions;
    const unread = unreadLists(draft, needed);
    const refuseBlocked = (blocked) =>
      discard(
        `The ${actionName} draft would be addressed to ${inlineText(blocked.blocked.join(', '))}, which OUTLOOK_ALLOWED_RECIPIENTS does not allow (allowed recipients/domains: ${blocked.allowed.join(', ')}).`,
        replyAllowlistStep(sharedMailbox)
      );
    // A later read mustn't hide someone already known to be blocked (#573).
    const blocked = findBlockedRecipients(recipientsOf(draft));
    if (blocked) return refuseBlocked(blocked);

    if (unread.length || (additions.length && !etag)) {
      // If the create answer passed the allowlist, keep the draft even
      // when the read for a version fails (#573).
      const unchecked = allowlist && unread.length > 0;
      const failedRead = (reason) =>
        unchecked
          ? discard(
              `The ${actionName} draft's recipients could not be checked against OUTLOOK_ALLOWED_RECIPIENTS (${reason}).`,
              ALLOWLIST_CHECK_FAILED_STEP
            )
          : unfinished(reason);
      let current;
      try {
        current = await callGraphAPI(accessToken, 'GET', path(), null, {
          $select: ['id', ...RECIPIENT_FIELDS].join(','),
        });
      } catch (error) {
        if (!unchecked && isDraftMissing(error, sharedMailbox)) {
          return missing();
        }
        return failedRead(failureReason(error));
      }
      const refused = findBlockedRecipients(recipientsOf(current));
      if (refused) return refuseBlocked(refused);
      known = mergeDraft(draft, current);
      const missingLists = unreadLists(current, needed);
      if (missingLists.length) {
        return failedRead(
          `Microsoft Graph did not return ${argumentNames(missingLists)}`
        );
      }
      etag = current?.['@odata.etag'] || etag;
    }
    // The lists sent back are the ones just read: never over a newer edit
    if (additions.length && !etag) {
      return unfinished('Microsoft Graph gave no version for the draft');
    }
    for (const field of additions) {
      const before = known[field];
      const after = addRecipients(before, extras[field]);
      if (after.length > before.length) changes[field] = after;
      else delete changes[field];
    }
  }

  if (Object.keys(changes).length === 0) return { draft: known };
  try {
    const updated = await callGraphAPI(
      accessToken,
      'PATCH',
      path(),
      changes,
      ...(etag ? [{}, { 'If-Match': etag }] : [])
    );
    // Only unchanged fields can still use the pre-PATCH values (#573).
    const saved = mergeDraft(known, updated);
    const unconfirmed = Object.keys(changes).filter((field) => {
      const value = updated?.[field];
      if (field === 'subject') return typeof value !== 'string';
      if (field === 'importance') {
        return !['low', 'normal', 'high'].includes(value);
      }
      return (
        !Array.isArray(value) ||
        value.some(
          (person) =>
            typeof person?.emailAddress?.address !== 'string' ||
            !person.emailAddress.address.trim()
        )
      );
    });
    for (const field of unconfirmed) delete saved[field];
    return { draft: saved, unconfirmed };
  } catch (error) {
    const names = fieldNames(changes);
    let reason = failureReason(error);
    const refused = nothingWritten(error);
    if (isDraftMissing(error, sharedMailbox)) {
      if (refused) return missing(names);
      return {
        error: toolError(
          `The ${actionName} draft was created. Its fields may have been set before the retry failed to find it (${reason}).`,
          {
            nextStep: `Look for the draft in Outlook and check ${names} before editing it. Repeating the ${actionName} could make a second draft.`,
          }
        ),
      };
    }
    const { status, code } = failureDetails(error);
    if (refused && code === 'ErrorInvalidRecipients') {
      reason += '. Check each recipient address';
    }
    if (status === 412) {
      reason = 'it was changed somewhere else in the meantime';
    }
    if (!refused) {
      return unfinished(`${reason}, though they may have been set`, names);
    }
    const result = unfinished(reason, names);
    // Its text carries its own next step
    const denied = sharedSendError(
      error,
      sharedMailbox,
      `setting ${names} on the ${actionName} draft`
    );
    if (denied) result.error.content[0].text += `\n\n${denied.content[0].text}`;
    return result;
  }
}

/**
 * The error for a reply or forward draft that exists without the fields the
 * call gave. It names who is on it, because finishing it with action=update
 * replaces whole lists.
 * @param {object} draft - The draft as far as it is known
 * @param {{actionName: string, names: string, reason: string, sharedMailbox: string|null}} what
 * @returns {object} MCP tool error
 */
function unfinishedDraft(draft, { actionName, names, reason, sharedMailbox }) {
  const unread = unreadLists(draft);
  const people = Object.entries(RECIPIENT_ARGS)
    .filter(([, field]) => !unread.includes(field) && draft[field].length > 0)
    .map(
      ([name, field]) =>
        `${name}: ${inlineText(draft[field].map(shortAddress).filter(Boolean).join(', '))}`
    );
  const lastRead =
    (people.length > 0 ? ` When last read it had ${people.join('; ')}.` : '') +
    (unread.length > 0
      ? ` Who is on its ${argumentNames(unread)} could not be read.`
      : '');
  return toolError(
    `The ${actionName} draft was created, but ${names} could not be set on it (${reason}). The draft is in ${draftsOf(sharedMailbox)} with ID \`${draft.id}\`.${lastRead}`,
    {
      nextStep: `Read the draft first, because it may have changed. Then finish it in Outlook, or with draft action=update id=${draft.id}${sharedMailboxArg(sharedMailbox)}, which counts towards the draft session limit: to, cc and bcc replace the whole list there, so include the people who should stay. Repeating the ${actionName} would make a second draft. Show the user the draft before it is sent.`,
    }
  );
}

/**
 * Delete a draft this call created but can't keep, and give its session slot
 * back once it is gone (#299). It can't be held to the version created:
 * Exchange ignores If-Match on a message DELETE (live test, Dec 2026).
 * @param {string} accessToken
 * @param {{prefix: string, sharedMailbox: string|null}} mailbox
 * @param {object} draft - The new draft
 * @param {{reason: string, nextStep: string}} why - Shown to the caller
 * @returns {Promise<{error: object}>} The refusal, saying whether the draft
 *   is still there
 */
async function discardDraft(
  accessToken,
  { prefix, sharedMailbox },
  draft,
  { reason, nextStep }
) {
  try {
    await deleteDraft(accessToken, prefix, draft.id, true);
  } catch (error) {
    if (error instanceof DraftGuardError && error.notDraft) {
      const outcome = error.afterServerError
        ? 'could not confirm the deletion'
        : 'were throttled';
      return {
        error: toolError(
          `${reason} Microsoft Graph created the draft. We tried to delete it but ${outcome}. The latest check shows message ${codeSpan(draft.id)} is not a draft. We did not try to delete it again.`,
          {
            nextStep: `Check the message in Outlook. ${nextStep}`,
          }
        ),
      };
    }
    if (error instanceof DraftGuardError && error.afterServerError) {
      return {
        error: toolError(`${reason} ${GONE_AFTER_DELETE}`, {
          nextStep: `If unsure, check ${draftsOf(sharedMailbox)} in Outlook. Do not send it. ${nextStep}`,
        }),
      };
    }
    // Moving a draft changes its ID, so "not found" doesn't prove it is gone
    const refused = nothingWritten(error);
    if (
      error instanceof DraftGuardError ||
      isDraftMissing(error, sharedMailbox)
    ) {
      const missing = refused
        ? 'was not there to delete: it may be gone already, or have been moved to another folder.'
        : 'may have been deleted on the first attempt. The retry could not find it.';
      return {
        error: toolError(`${reason} The draft Graph created ${missing}`, {
          nextStep:
            `Look for it in Outlook, and delete it if it is still there. Do not send it. ${nextStep}`.trim(),
        }),
      };
    }
    const where = refused
      ? `could not be deleted (${failureReason(error)}), so it is still in ${draftsOf(sharedMailbox)}`
      : `may not have been deleted (${failureReason(error)}), so it may still be in ${draftsOf(sharedMailbox)}`;
    const remove = refused
      ? 'Delete'
      : 'Check Outlook first. If it is still there, delete';
    return {
      error: toolError(
        `${reason} The draft Graph created ${where} with ID \`${draft.id}\`. Do not send it.`,
        {
          nextStep:
            `${remove} it with draft action=delete id=${draft.id}${sharedMailboxArg(sharedMailbox)} (or in Outlook). ${nextStep}`.trim(),
        }
      ),
    };
  }
  releaseRateLimit('draft');
  return {
    error: toolError(
      `${reason} The draft Graph created was deleted, so nothing was kept.`,
      { nextStep }
    ),
  };
}

/**
 * Create a forward draft from an existing message
 */
async function handleForwardDraft(args, { prefix, sharedMailbox }) {
  const { id, to, body, comment } = args;

  if (splitAddresses(to).length === 0) {
    return toolError('Forward recipient (to) is required for forward.', {
      nextStep: addressNeededStep('to'),
    });
  }

  const emptyList = refuseEmptyLists(args);
  if (emptyList) return emptyList;

  const textError = refuseReplyText(args);
  if (textError) return textError;
  const text = comment || body;
  const bodyFormat = text ? bodyFormatOf(text, args.bodyFormat) : null;

  const { toRecipients, ...extras } = newDraftFields(args);

  // Check recipient allowlist
  const allowlistError = checkRecipientAllowlist([
    ...toRecipients,
    ...recipientsOf(extras),
  ]);
  if (allowlistError) return allowlistError;

  // Refuse before sign-in, but take the slot only once signed in (#431)
  const limitError = peekRateLimit('draft');
  if (limitError) return limitError;

  const requestBody = {
    toRecipients,
  };

  if (comment) {
    requestBody.comment = asHtml(comment, bodyFormat);
  } else if (body) {
    requestBody.message = {
      body: {
        contentType: bodyFormat.format,
        content: body,
      },
    };
  }
  if (sharedMailbox) {
    requestBody.message = {
      ...requestBody.message,
      from: sharedFrom(sharedMailbox),
    };
  }

  let uncertainNextStep;
  try {
    const accessToken = await ensureAuthenticated();

    const rateLimitError = checkRateLimit('draft');
    if (rateLimitError) return rateLimitError;

    uncertainNextStep = checkCreatedDraft(sharedMailbox);
    const draft = await writeWithSlot('draft', () =>
      callGraphAPI(
        accessToken,
        'POST',
        `${prefix}/messages/${idSegment(id)}/createForward`,
        requestBody
      )
    );
    const finished = await finishNewDraft(
      accessToken,
      { prefix, sharedMailbox },
      draft,
      { actionName: 'forward', extras, filledIn: false }
    );
    return formatNewDraft(
      finished,
      'Forward draft created',
      bodyFormat,
      sharedMailbox
    );
  } catch (error) {
    return handleError('creating forward draft', error, {
      sharedMailbox,
      uncertainNextStep,
    });
  }
}

/** Only a draft create takes no ID. Give it no stale-ID advice (#570). */
function handleError(
  actionLabel,
  error,
  { sharedMailbox, uncertainNextStep, takesId = true }
) {
  if (error instanceof DraftGuardError) {
    return toolError(error.message, { nextStep: error.nextStep });
  }

  if (!uncertainNextStep || nothingWritten(error)) {
    const denied = sharedSendError(error, sharedMailbox, actionLabel);
    if (denied) return denied;
  }

  const check = takesId
    ? draftIdNextStep(sharedMailbox)
    : 'Check the recipient addresses and draft contents before trying again.';
  return graphFailureError(error, `Error ${actionLabel}`, {
    sharedMailbox,
    refused: 'draft request',
    byCode: SEND_HINTS,
    byStatus: { 400: check, 404: check },
    uncertainNextStep,
  });
}

module.exports = handleDraft;

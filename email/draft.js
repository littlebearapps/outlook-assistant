/**
 * Draft email functionality
 *
 * Supports creating, updating, sending, and deleting drafts,
 * plus creating reply/reply-all/forward drafts from existing messages.
 */
const config = require('../config');
const { callGraphAPI } = require('../utils/graph-api');
const { idSegment } = require('../utils/graph-path');
const { ensureAuthenticated } = require('../auth');
const {
  checkRateLimit,
  peekRateLimit,
  releaseRateLimit,
  writeWithSlot,
  checkRecipientAllowlist,
  findBlockedRecipients,
  getRecipientAllowlist,
  formatDryRunPreview,
} = require('../utils/safety');
const { handleGetMailTips } = require('./mail-tips');
const {
  SENDER_FIELDS,
  personIn,
  personLabel,
  samePerson,
  ownAccount,
  isOwn,
} = require('./sender');
const { bodyFormatOf, bodyFormatLabel } = require('../utils/body-format');
const { toolError } = require('../utils/tool-error');
const {
  failureDetails,
  graphFailureError,
  failureReason,
  sharedSendError,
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

/**
 * Format comma-separated email string into Graph API recipient objects
 * @param {string} recipientString - Comma-separated email addresses
 * @returns {Array<{emailAddress: {address: string}}>}
 */
function formatRecipients(recipientString) {
  if (!recipientString) return [];
  return recipientString.split(',').map((email) => ({
    emailAddress: { address: email.trim() },
  }));
}

/** Graph fields holding a message's recipients. */
const RECIPIENT_FIELDS = ['toRecipients', 'ccRecipients', 'bccRecipients'];

/**
 * Every to/cc/bcc recipient on a Graph message.
 * @param {object} message - Graph message
 * @returns {Array<{emailAddress: {address: string}}>}
 */
function recipientsOf(message) {
  return RECIPIENT_FIELDS.flatMap((field) => message?.[field] || []);
}

/**
 * The format of the body a call passes, or null when it passes none.
 * @param {{body?: string, bodyFormat?: 'text'|'html'}} args
 */
function draftBodyFormat({ body, bodyFormat }) {
  return body === undefined ? null : bodyFormatOf(body, bodyFormat);
}

/** `body` isn't a drop-in for `comment`: it replaces the generated content. */
const COMMENT_FORMAT_NEXT_STEP =
  'Leave bodyFormat out to use the comment. Passing the text as body with bodyFormat also works, but body replaces the default content of the draft, which can include the quoted original.';

const NO_BODY_NEXT_STEP = 'Leave bodyFormat out, or pass the text it is for.';

/**
 * Refuse `bodyFormat` on a call where it would change nothing, rather than
 * let the caller think it did (#404).
 * @param {string} reason - What the call has instead of a body
 * @param {string} nextStep
 */
function unusedBodyFormat(reason, nextStep) {
  return toolError(
    `bodyFormat applies only to body, and ${reason}. Nothing was changed.`,
    { nextStep }
  );
}

/**
 * Build a message object from draft parameters
 * @param {object} args - Draft parameters
 * @param {{format: string}|null} bodyFormat - From `draftBodyFormat`
 * @returns {object} - Graph API message object
 */
function buildMessageObject(args, bodyFormat) {
  const { to, cc, bcc, subject, body, importance } = args;
  const message = {};

  if (subject !== undefined) message.subject = subject;
  if (bodyFormat) {
    message.body = {
      contentType: bodyFormat.format,
      content: body,
    };
  }
  if (importance) message.importance = importance;

  const toRecipients = formatRecipients(to);
  const ccRecipients = formatRecipients(cc);
  const bccRecipients = formatRecipients(bcc);

  if (toRecipients.length > 0) message.toRecipients = toRecipients;
  if (ccRecipients.length > 0) message.ccRecipients = ccRecipients;
  if (bccRecipients.length > 0) message.bccRecipients = bccRecipients;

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
 * @returns {object} - MCP response
 */
function formatDraftResponse(draft, actionLabel, bodyFormat) {
  const to = (draft.toRecipients || [])
    .map((r) => r.emailAddress?.address)
    .join(', ');

  let text = `${actionLabel}.\n\n`;
  text += `**ID**: \`${draft.id}\`\n`;
  if (draft.subject) text += `**Subject**: ${draft.subject}\n`;
  if (to) text += `**To**: ${to}\n`;
  if (bodyFormat) {
    text += `**Body format**: ${bodyFormatLabel(bodyFormat)}\n`;
  }
  if (draft.lastModifiedDateTime) {
    text += `**Modified**: ${draft.lastModifiedDateTime}\n`;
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

/**
 * Refuse to mutate anything that is not an unsent draft. Graph's PATCH,
 * DELETE and /send accept any message id, so without this check a received
 * or sent message could be edited, deleted or re-sent (#246).
 * @param {string} accessToken - Graph access token
 * @param {string} prefix - Mailbox prefix: `me` or `users/{mailbox}`
 * @param {string} id - Message id the caller passed as the draft id
 * @param {string} action - The draft action being guarded (for the message)
 * @param {string[]} [extraFields] - Further fields to fetch in the same GET
 * @returns {Promise<object>} The draft, with id, isDraft, subject and extraFields
 * @throws {DraftGuardError} If the id is not a draft or does not exist
 */
async function assertIsDraft(
  accessToken,
  prefix,
  id,
  action,
  extraFields = []
) {
  const sharedMailbox = prefix === 'me' ? null : prefix.slice('users/'.length);
  let message;
  try {
    message = await callGraphAPI(
      accessToken,
      'GET',
      `${prefix}/messages/${idSegment(id)}`,
      null,
      {
        $select: ['id', 'isDraft', 'subject', ...extraFields].join(','),
      }
    );
  } catch (error) {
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

  if (message?.isDraft !== true) {
    const subject = message?.subject ? ` ("${message.subject}")` : '';
    throw new DraftGuardError(
      `Message \`${id}\`${subject} is not a draft, so draft action=${action} refused it and nothing was changed. update/send/delete only act on unsent drafts.`,
      notADraftNextStep(sharedMailbox)
    );
  }
  return message;
}

/**
 * Whether a shared draft's `from` is the mailbox the call names. Graph
 * stores the mailbox's primary address in `from`, so a caller who named it
 * by an alias gets a different string: then the draft is looked up through
 * `from` itself, which only finds it when both name the same mailbox (IDs
 * belong to their mailbox).
 * @param {string} accessToken
 * @param {string|undefined} from - The draft's stored From address
 * @param {string} sharedMailbox - The mailbox the call names
 * @param {string} id - The draft's ID
 * @returns {Promise<boolean>}
 * @throws If the look-up fails for another reason (an outage, throttling)
 */
async function isFromMailbox(accessToken, from, sharedMailbox, id) {
  if (!from) return false;
  if (from.toLowerCase() === sharedMailbox.toLowerCase()) return true;
  let prefix;
  try {
    prefix = buildMailboxPrefix(from);
  } catch {
    return false;
  }
  if (prefix === 'me') return false;
  try {
    await callGraphAPI(
      accessToken,
      'GET',
      `${prefix}/messages/${idSegment(id)}`,
      null,
      {
        $select: 'id',
      }
    );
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
  const bodyFormat = draftBodyFormat(args);
  const message = buildMessageObject(args, bodyFormat);
  if (sharedMailbox) message.from = sharedFrom(sharedMailbox);

  // Check recipient allowlist if recipients specified
  const allRecipients = [
    ...(message.toRecipients || []),
    ...(message.ccRecipients || []),
    ...(message.bccRecipients || []),
  ];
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

  try {
    const accessToken = await ensureAuthenticated();

    const rateLimitError = checkRateLimit('draft');
    if (rateLimitError) return rateLimitError;

    const draft = await writeWithSlot('draft', () =>
      callGraphAPI(accessToken, 'POST', `${prefix}/messages`, message)
    );
    const response = formatDraftResponse(draft, 'Draft created', bodyFormat);
    if (tipsResult) {
      response.content[0].text += `\n---\n\n${tipsResult.content[0]?.text || ''}`;
      response._meta.mailTips = tipsResult._meta;
    }
    return response;
  } catch (error) {
    return handleError('creating draft', error, { sharedMailbox });
  }
}

/**
 * Update an existing draft
 */
async function handleUpdateDraft(args, { prefix, sharedMailbox }) {
  const { id } = args;

  if (!id) {
    return toolError('Draft ID (id) is required for update.');
  }

  const bodyFormat = draftBodyFormat(args);
  if (args.bodyFormat && !bodyFormat) {
    return unusedBodyFormat(
      'this update has no body',
      'Pass the full new body with bodyFormat to change the format of the draft, or leave bodyFormat out.'
    );
  }

  const message = buildMessageObject(args, bodyFormat);
  // An update as a shared mailbox also sets From back to it, so a draft
  // refused on send for its From can be fixed here.
  if (sharedMailbox) message.from = sharedFrom(sharedMailbox);

  // Check recipient allowlist if recipients changed
  const allRecipients = [
    ...(message.toRecipients || []),
    ...(message.ccRecipients || []),
    ...(message.bccRecipients || []),
  ];
  if (allRecipients.length > 0) {
    const allowlistError = checkRecipientAllowlist(allRecipients);
    if (allowlistError) return allowlistError;
  }

  // A blocked or used-up limit refuses before sign-in or any Graph request
  // (#433); the slot itself is taken right before the write (#431).
  const limitError = peekRateLimit('draft');
  if (limitError) return limitError;

  try {
    const accessToken = await ensureAuthenticated();
    // Refusals must not consume a rate-limit slot, so check before counting
    await assertIsDraft(accessToken, prefix, id, 'update');

    const rateLimitError = checkRateLimit('draft');
    if (rateLimitError) return rateLimitError;

    const draft = await writeWithSlot('draft', () =>
      callGraphAPI(
        accessToken,
        'PATCH',
        `${prefix}/messages/${idSegment(id)}`,
        message
      )
    );
    return formatDraftResponse(draft, 'Draft updated', bodyFormat);
  } catch (error) {
    return handleError('updating draft', error, { sharedMailbox });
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
 * @returns {Promise<object|null>} The refusal, or null to send
 * @throws If the From look-up of a shared draft fails
 */
async function refuseOtherSender(accessToken, draft, sharedMailbox, id) {
  const from = personIn(draft.from);
  const sender = personIn(draft.sender);
  const unchanged = `The draft is unchanged and still in ${draftsOf(sharedMailbox)}.`;

  // A shared draft whose From was changed (in Outlook, say) would go out as
  // someone else while the call names this mailbox (#422).
  if (
    sharedMailbox &&
    !(await isFromMailbox(accessToken, from?.address, sharedMailbox, id))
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
  let account;
  try {
    account = await ownAccount(accessToken);
  } catch (error) {
    return graphFailureError(error, unknown, {
      refused: `check of whether the draft is yours (${names}), so the draft was not sent`,
    });
  }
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
 * Send an existing draft
 */
async function handleSendDraft(args, { prefix, sharedMailbox }) {
  const { id } = args;

  if (!id) {
    return toolError('Draft ID (id) is required for send.');
  }

  // A blocked or used-up limit refuses before sign-in or any Graph request
  // (#433); the slot itself is taken right before the write (#431).
  const limitError = peekRateLimit('send-email');
  if (limitError) return limitError;

  // Only a failure of the send POST itself may have sent the draft; a failed
  // lookup or check before it gets the ordinary retry step.
  let sendAttempted = false;
  try {
    const accessToken = await ensureAuthenticated();
    // Fetch the recipients as they are now: the draft may have been edited
    // (here or in Outlook) since it was created.
    const draft = await assertIsDraft(accessToken, prefix, id, 'send', [
      ...RECIPIENT_FIELDS,
      ...SENDER_FIELDS,
    ]);
    const blocked = findBlockedRecipients(recipientsOf(draft));
    if (blocked) {
      return toolError(
        `Draft not sent: it is addressed to ${blocked.blocked.join(', ')}, which OUTLOOK_ALLOWED_RECIPIENTS does not allow (allowed recipients/domains: ${blocked.allowed.join(', ')}). The draft is unchanged and still in ${draftsOf(sharedMailbox)}.`,
        {
          nextStep: `Remove those recipients from the draft (in Outlook, or with draft action=update${sharedMailboxArg(sharedMailbox)}), or ask the user to add them to OUTLOOK_ALLOWED_RECIPIENTS.`,
        }
      );
    }

    // After the recipients, which need no further request.
    const refusal = await refuseOtherSender(
      accessToken,
      draft,
      sharedMailbox,
      id
    );
    if (refusal) return refusal;

    // Rate limit via send-email counter (shares limit with direct sends)
    const rateLimitError = checkRateLimit('send-email');
    if (rateLimitError) return rateLimitError;

    sendAttempted = true;
    await writeWithSlot('send-email', () =>
      callGraphAPI(
        accessToken,
        'POST',
        `${prefix}/messages/${idSegment(id)}/send`
      )
    );
    const sentItems = sharedMailbox
      ? `the Sent Items of ${sharedMailbox}`
      : 'Sent Items';
    return {
      content: [
        {
          type: 'text',
          text: `Draft sent successfully.\n\n**From**: ${sentAs(draft)}\n\n**Note**: The draft ID \`${id}\` is no longer valid — the message has been moved to ${sentItems} with a new ID.`,
        },
      ],
    };
  } catch (error) {
    return handleError('sending draft', error, {
      sharedMailbox,
      sendAttempted,
    });
  }
}

/**
 * Delete a draft
 */
async function handleDeleteDraft(args, { prefix, sharedMailbox }) {
  const { id } = args;

  if (!id) {
    return toolError('Draft ID (id) is required for delete.');
  }

  try {
    const accessToken = await ensureAuthenticated();
    await assertIsDraft(accessToken, prefix, id, 'delete');
    await callGraphAPI(
      accessToken,
      'DELETE',
      `${prefix}/messages/${idSegment(id)}`
    );
    return {
      content: [
        {
          type: 'text',
          text: `Draft \`${id}\` deleted. It skips Deleted Items and goes to Recoverable Items, where Outlook's "Recover deleted items" can restore it for a limited time, depending on your account.`,
        },
      ],
    };
  } catch (error) {
    return handleError('deleting draft', error, { sharedMailbox });
  }
}

/**
 * Create a reply or reply-all draft from an existing message
 */
async function handleReplyDraft(args, { prefix, sharedMailbox }, endpoint) {
  const { id, body, comment } = args;

  if (!id) {
    return toolError(
      `Message ID (id) is required for ${endpoint === 'createReplyAll' ? 'reply-all' : 'reply'}.`
    );
  }

  if (comment && body) {
    return toolError(
      'Cannot use both comment and body. Use comment for a short prepended note, or body for full HTML/text content.'
    );
  }

  if (comment && args.bodyFormat) {
    return unusedBodyFormat('this call uses comment', COMMENT_FORMAT_NEXT_STEP);
  }
  if (!comment && !body && args.bodyFormat) {
    return unusedBodyFormat('this call has no body', NO_BODY_NEXT_STEP);
  }
  const bodyFormat = body ? draftBodyFormat(args) : null;

  const requestBody = {};
  if (comment) {
    requestBody.comment = comment;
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

  try {
    const accessToken = await ensureAuthenticated();

    // Taken before the draft is created, and given back only when nothing is
    // definitely left behind (#299): Graph rejected the create with a 4xx, or
    // the allowlist refused the reply and its draft was deleted again. A
    // timeout, 5xx or failed delete may leave a draft, so the slot stays used.
    const rateLimitError = checkRateLimit('draft');
    if (rateLimitError) return rateLimitError;

    const draft = await writeWithSlot('draft', () =>
      callGraphAPI(
        accessToken,
        'POST',
        `${prefix}/messages/${idSegment(id)}/${endpoint}`,
        Object.keys(requestBody).length > 0 ? requestBody : null
      )
    );

    // Graph fills in the recipients from the original message, so they can
    // only be checked once the draft exists.
    const refusal = await refuseBlockedReply(
      accessToken,
      { prefix, sharedMailbox },
      draft,
      actionName
    );
    if (refusal) {
      if (refusal.draftDeleted) releaseRateLimit('draft');
      return refusal.error;
    }

    return formatDraftResponse(
      draft,
      `${actionName.charAt(0).toUpperCase()}${actionName.slice(1)} draft created`,
      bodyFormat
    );
  } catch (error) {
    return handleError(`creating ${actionName} draft`, error, {
      sharedMailbox,
    });
  }
}

/**
 * When a recipient allowlist is configured, check the recipients Graph put
 * on a new reply draft. If any is not allowed, delete the draft and return a
 * refusal; otherwise return null.
 * @param {string} accessToken - Graph access token
 * @param {{prefix: string, sharedMailbox: string|null}} mailbox - The
 *   mailbox the draft was created in
 * @param {object} draft - The draft Graph returned from createReply/createReplyAll
 * @param {string} actionName - 'reply' or 'reply-all'
 * @returns {Promise<{error: object, draftDeleted: boolean}|null>} The
 *   refusal and whether its draft was deleted, or null to keep the draft
 */
async function refuseBlockedReply(
  accessToken,
  { prefix, sharedMailbox },
  draft,
  actionName
) {
  if (!getRecipientAllowlist()) return null;

  let reason;
  let nextStep;
  try {
    let message = draft;
    if (!RECIPIENT_FIELDS.every((field) => Array.isArray(draft?.[field]))) {
      message = await callGraphAPI(
        accessToken,
        'GET',
        `${prefix}/messages/${idSegment(draft.id)}`,
        null,
        { $select: ['id', ...RECIPIENT_FIELDS].join(',') }
      );
    }
    const blocked = findBlockedRecipients(recipientsOf(message));
    if (!blocked) return null;
    reason = `The ${actionName} draft would be addressed to ${blocked.blocked.join(', ')}, which OUTLOOK_ALLOWED_RECIPIENTS does not allow (allowed recipients/domains: ${blocked.allowed.join(', ')}).`;
    const inMailbox = sharedMailbox
      ? `, both with sharedMailbox=${sharedMailbox}`
      : '';
    nextStep = `Reply only to allowed recipients (for example, action=reply rather than reply-all, or draft action=create addressed to them${inMailbox}), or ask the user to add those recipients to OUTLOOK_ALLOWED_RECIPIENTS.`;
  } catch (error) {
    // Unchecked recipients are treated like blocked ones.
    reason = `The ${actionName} draft's recipients could not be checked against OUTLOOK_ALLOWED_RECIPIENTS (${failureReason(error)}).`;
    nextStep = 'Try the call again.';
  }

  try {
    await callGraphAPI(
      accessToken,
      'DELETE',
      `${prefix}/messages/${idSegment(draft.id)}`
    );
  } catch (error) {
    const stillThere = toolError(
      `${reason} The draft Graph created could not be deleted (${failureReason(error)}), so it is still in ${draftsOf(sharedMailbox)} with ID \`${draft.id}\`. Do not send it.`,
      {
        nextStep: `Delete it with draft action=delete id=${draft.id}${sharedMailboxArg(sharedMailbox)} (or in Outlook). ${nextStep}`,
      }
    );
    return { error: stillThere, draftDeleted: false };
  }

  return {
    error: toolError(
      `${reason} The draft Graph created was deleted, so nothing was kept.`,
      { nextStep }
    ),
    draftDeleted: true,
  };
}

/**
 * Create a forward draft from an existing message
 */
async function handleForwardDraft(args, { prefix, sharedMailbox }) {
  const { id, to, body, comment } = args;

  if (!id) {
    return toolError('Message ID (id) is required for forward.');
  }

  if (!to) {
    return toolError('Forward recipient (to) is required for forward.');
  }

  if (comment && body) {
    return toolError(
      'Cannot use both comment and body. Use comment for a short prepended note, or body for full HTML/text content.'
    );
  }

  if (comment && args.bodyFormat) {
    return unusedBodyFormat('this call uses comment', COMMENT_FORMAT_NEXT_STEP);
  }
  if (!comment && !body && args.bodyFormat) {
    return unusedBodyFormat('this call has no body', NO_BODY_NEXT_STEP);
  }
  const bodyFormat = body ? draftBodyFormat(args) : null;

  const toRecipients = formatRecipients(to);

  // Check recipient allowlist
  const allowlistError = checkRecipientAllowlist(toRecipients);
  if (allowlistError) return allowlistError;

  // Refuse before sign-in, but take the slot only once signed in (#431)
  const limitError = peekRateLimit('draft');
  if (limitError) return limitError;

  const requestBody = {
    toRecipients,
  };

  if (comment) {
    requestBody.comment = comment;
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

  try {
    const accessToken = await ensureAuthenticated();

    const rateLimitError = checkRateLimit('draft');
    if (rateLimitError) return rateLimitError;

    const draft = await writeWithSlot('draft', () =>
      callGraphAPI(
        accessToken,
        'POST',
        `${prefix}/messages/${idSegment(id)}/createForward`,
        requestBody
      )
    );
    return formatDraftResponse(draft, 'Forward draft created', bodyFormat);
  } catch (error) {
    return handleError('creating forward draft', error, { sharedMailbox });
  }
}

/**
 * Standard error handler
 * @param {string} actionLabel - What failed, e.g. "sending draft"
 * @param {unknown} error - The caught failure
 * @param {{sharedMailbox?: string|null, sendAttempted?: boolean}} [options] -
 *   sharedMailbox: the shared mailbox acted as, if any; sendAttempted: the
 *   send POST ran, so a timeout or server error may have sent the draft
 */
function handleError(
  actionLabel,
  error,
  { sharedMailbox = null, sendAttempted = false } = {}
) {
  if (error instanceof DraftGuardError) {
    return toolError(error.message, { nextStep: error.nextStep });
  }

  const denied = sharedSendError(error, sharedMailbox, actionLabel);
  if (denied) return denied;

  // Status and code only, never the Graph body (#408).
  return graphFailureError(error, `Error ${actionLabel}`, {
    sharedMailbox,
    refused: 'draft request',
    byStatus: {
      400: draftIdNextStep(sharedMailbox),
      404: draftIdNextStep(sharedMailbox),
    },
    ...(sendAttempted && {
      uncertainNextStep: draftSendRetryNextStep(sharedMailbox),
    }),
  });
}

module.exports = handleDraft;

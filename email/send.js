/**
 * Send email functionality
 */
const _config = require('../config'); // Reserved for future use
const { callGraphAPI } = require('../utils/graph-api');
const { ensureAuthenticated } = require('../auth');
const {
  checkRateLimit,
  peekRateLimit,
  writeWithSlot,
  checkRecipientAllowlist,
  formatDryRunPreview,
} = require('../utils/safety');
const { handleGetMailTips } = require('./mail-tips');
const { toolError } = require('../utils/tool-error');
const {
  graphFailureError,
  sharedSendError,
} = require('../utils/graph-failure');
const { resolveSendMailbox, sharedFrom } = require('../utils/mailbox');

/**
 * Next steps for the sendMail refusals worth a curated hint (#408). The Graph
 * body is never shown; a policy block is final, as the server rules say.
 */
const SEND_HINTS = {
  ErrorInvalidRecipients:
    'Check each recipient address (`get-mail-tips` can validate them), then retry.',
  ErrorMessageSizeExceeded:
    'The message is over the size limit: shorten it or remove attachments, then retry.',
  ErrorQuotaExceeded:
    'The mailbox is over its storage quota: free space in Outlook, then retry.',
  ErrorMessageSubmissionBlocked:
    'Microsoft blocked this account from sending (an outbound-spam or policy block). Report it to the user; do not retry through another tool.',
  ErrorSendAsDenied:
    'The account may not send as that address. Report it to the user; do not retry through another tool.',
};

/**
 * A send may have gone through before a timeout or a server error. A shared
 * send keeps its copy in the shared mailbox's Sent Items.
 * @param {string|null} sharedMailbox
 */
function sendRetryNextStep(sharedMailbox) {
  const where = sharedMailbox
    ? `folder=sent and sharedMailbox=${sharedMailbox}`
    : 'folder=sent';
  return `A timeout or server error can come after the message was sent: check Sent Items (\`search-emails\` with ${where}) before retrying.`;
}

/** A 400 on sendMail: the message as sent was refused. */
const SEND_REFUSED_NEXT_STEP =
  'Microsoft Graph refused the message as sent: check the recipients and content. A policy (DLP) block is final: report it, and do not route around it.';

/**
 * Mail-tip issues that stop a send until the caller passes
 * `acknowledgeWarnings: true` (#272), including a recipient Graph couldn't
 * check (#432). Custom tips and moderation are returned with the result but
 * do not block.
 */
const BLOCKING_TIP_LABELS = {
  outOfOffice: 'out of office',
  mailboxFull: 'mailbox full',
  deliveryRestricted: 'delivery restricted',
  external: 'external recipient',
  externalMembers: 'group with external members',
  notChecked: 'could not be checked',
};

// Only for a check that came back with tips and no warnings (#376): when no
// tips come back, the tips text already says Mail Tips is M365-only.
const DELIVERY_CAVEAT =
  'Graph flagged no warnings, which is not proof the email will be delivered.';

/**
 * One line per blocking issue, e.g. "- a@b.com: mailbox full".
 * @param {Array<{address: string, type: string}>} issues
 * @returns {string}
 */
function formatBlockingIssues(issues) {
  return issues
    .map((issue) => `- ${issue.address}: ${BLOCKING_TIP_LABELS[issue.type]}`)
    .join('\n');
}

/**
 * Send email handler
 * @param {object} args - Tool arguments
 * @returns {object} - MCP response
 */
async function handleSendEmail(args) {
  const {
    to,
    cc,
    bcc,
    subject,
    body,
    importance = 'normal',
    saveToSentItems = true,
    dryRun = false,
    checkRecipients = false,
    acknowledgeWarnings = false,
  } = args;

  // Validate required parameters
  if (!to) {
    return toolError('Recipient (to) is required.');
  }

  if (!subject) {
    return toolError('Subject is required.');
  }

  if (!body) {
    return toolError('Body content is required.');
  }

  // Refused before any request, dry runs included, while the opt-in is off.
  let prefix, sharedMailbox;
  try {
    ({ prefix, sharedMailbox } = resolveSendMailbox(args));
  } catch (error) {
    return toolError(`Email not sent: ${error.message}`, {
      nextStep: error.nextStep,
    });
  }

  try {
    // Format recipients
    const toRecipients = to.split(',').map((email) => {
      email = email.trim();
      return {
        emailAddress: {
          address: email,
        },
      };
    });

    const ccRecipients = cc
      ? cc.split(',').map((email) => {
          email = email.trim();
          return {
            emailAddress: {
              address: email,
            },
          };
        })
      : [];

    const bccRecipients = bcc
      ? bcc.split(',').map((email) => {
          email = email.trim();
          return {
            emailAddress: {
              address: email,
            },
          };
        })
      : [];

    // Check recipient allowlist (all recipients combined)
    const allRecipients = [...toRecipients, ...ccRecipients, ...bccRecipients];
    const allowlistError = checkRecipientAllowlist(allRecipients);
    if (allowlistError) return allowlistError;

    // Prepare email object (needed by both dryRun and actual send)
    const emailObject = {
      message: {
        subject,
        body: {
          contentType:
            /<(html|div|p|h[1-6]|br|table|ul|ol|li|span|a\s|img|strong|em|b|i)\b/i.test(
              body
            )
              ? 'html'
              : 'text',
          content: body,
        },
        toRecipients,
        ccRecipients: ccRecipients.length > 0 ? ccRecipients : undefined,
        bccRecipients: bccRecipients.length > 0 ? bccRecipients : undefined,
        importance,
        from: sharedFrom(sharedMailbox),
      },
      saveToSentItems,
    };

    // A blocked or used-up limit refuses a real send before sign-in or any
    // Graph request, the recipient check included (#433).
    if (!dryRun) {
      const limitError = peekRateLimit('send-email');
      if (limitError) return limitError;
    }

    // Pre-send mail tips check. The tips are kept out of emailObject: only
    // Graph message properties may go in the sendMail payload (#272).
    let mailTips = null;
    if (checkRecipients) {
      const allAddresses = allRecipients.map((r) => r.emailAddress.address);
      const tipsResult = await handleGetMailTips(
        { recipients: allAddresses },
        { prefix, sharedMailbox }
      );

      const tipsText = tipsResult.content[0]?.text || '';
      const blocking = (tipsResult._meta?.issues || []).filter(
        (issue) => BLOCKING_TIP_LABELS[issue.type]
      );

      // The caller asked for a check, so a failed check stops the send. A
      // dry run as a shared mailbox reports it as an error too; one from the
      // signed-in mailbox keeps its preview and adds the note below (#432).
      if (tipsResult.isError && (!dryRun || sharedMailbox)) {
        return toolError(
          `Email not sent: the recipient check failed.\n\n${tipsText}`,
          tipsText.includes('Next step:')
            ? {}
            : {
                nextStep:
                  'Retry the call, or call send-email without checkRecipients to send without the check.',
              }
        );
      }
      // In dry-run mode, always include mail tips in the preview
      if (dryRun) {
        const preview = formatDryRunPreview(emailObject);
        // Both causes a real send refuses for (#432). A failed check is
        // refused whether or not warnings are acknowledged.
        let refusalNote = '';
        if (tipsResult.isError) {
          refusalNote =
            '\n\nNote: a real send would be refused because the recipient check failed (see above). Retry the check, or call send-email without checkRecipients to send without it.';
        } else if (blocking.length > 0 && !acknowledgeWarnings) {
          refusalNote = `\n\nNote: a real send would be refused until acknowledgeWarnings: true is passed, because of:\n${formatBlockingIssues(blocking)}`;
        }
        return {
          content: [
            {
              type: 'text',
              text: `${tipsText}\n\n---\n\n${preview.content[0].text}${refusalNote}`,
            },
          ],
          _meta: { mailTips: tipsResult._meta },
        };
      }

      if (blocking.length > 0 && !acknowledgeWarnings) {
        return toolError(
          `Email not sent: the recipient check flagged ${blocking.length} issue(s):\n${formatBlockingIssues(blocking)}\n\n${tipsText}`,
          {
            nextStep:
              'Show these warnings to the user. If they still want to send, call send-email again with the same arguments plus acknowledgeWarnings: true; otherwise change the recipients.',
          }
        );
      }

      mailTips = { text: tipsText, meta: tipsResult._meta, blocking };
    }

    // Dry-run mode: return preview without sending
    if (dryRun) {
      return formatDryRunPreview(emailObject);
    }

    // Get access token
    const accessToken = await ensureAuthenticated();

    // Take the slot only once signed in, right before the write (#431)
    const rateLimitError = checkRateLimit('send-email');
    if (rateLimitError) return rateLimitError;

    // Make API call to send email. For a shared mailbox, `users/{mailbox}`
    // saves the sent copy (by default) in that mailbox's Sent Items.
    await writeWithSlot('send-email', () =>
      callGraphAPI(accessToken, 'POST', `${prefix}/sendMail`, emailObject)
    );

    const sentText = `Email sent successfully!\n\n${sharedMailbox ? `From: ${sharedMailbox}\n` : ''}Subject: ${subject}\nRecipients: ${toRecipients.length}${ccRecipients.length > 0 ? ` + ${ccRecipients.length} CC` : ''}${bccRecipients.length > 0 ? ` + ${bccRecipients.length} BCC` : ''}\nMessage Length: ${body.length} characters`;

    if (!mailTips) {
      return { content: [{ type: 'text', text: sentText }] };
    }

    // Empty tips already carry their own M365-only note; tips with warnings
    // need no caveat (#376).
    const caveat =
      mailTips.meta?.allEmpty || mailTips.meta?.warningCount > 0
        ? ''
        : `\n\n${DELIVERY_CAVEAT}`;
    const acknowledged =
      mailTips.blocking.length > 0
        ? `\n\nSent with ${mailTips.blocking.length} acknowledged warning(s):\n${formatBlockingIssues(mailTips.blocking)}`
        : '';
    return {
      content: [
        {
          type: 'text',
          text: `${sentText}${acknowledged}\n\n---\n\n${mailTips.text}${caveat}`,
        },
      ],
      _meta: { mailTips: mailTips.meta },
    };
  } catch (error) {
    const denied = sharedSendError(error, sharedMailbox, 'sending email');
    if (denied) return denied;

    return graphFailureError(error, 'Error sending email', {
      sharedMailbox,
      refused: 'send',
      byCode: SEND_HINTS,
      byStatus: {
        400: SEND_REFUSED_NEXT_STEP,
        404: SEND_REFUSED_NEXT_STEP,
        413: SEND_HINTS.ErrorMessageSizeExceeded,
      },
      uncertainNextStep: sendRetryNextStep(sharedMailbox),
    });
  }
}

module.exports = handleSendEmail;

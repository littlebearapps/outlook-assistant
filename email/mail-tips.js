/**
 * Mail tips functionality — pre-send validation via Graph API
 *
 * Checks recipients for out-of-office, mailbox full, external,
 * delivery restrictions, and more before sending.
 */
const { callGraphAPI } = require('../utils/graph-api');
const { ensureAuthenticated } = require('../auth');
const { toolError } = require('../utils/tool-error');
const { clipText } = require('../utils/clip-text');
const { inlineText, codeSpan } = require('../utils/response-formatter');
const { addressNeededStep, splitAddresses } = require('../utils/recipients');
const {
  graphFailureError,
  sharedSendError,
} = require('../utils/graph-failure');

/**
 * All available mail tip types from Microsoft Graph API
 */
const MAIL_TIP_TYPES = [
  'automaticReplies',
  'mailboxFullStatus',
  'customMailTip',
  'externalMemberCount',
  'totalMemberCount',
  'maxMessageSize',
  'deliveryRestriction',
  'moderationStatus',
  'recipientScope',
  'recipientSuggestions',
];

// Keep each end in the zone Graph supplied, without assuming UTC (#575).
function scheduleTime(time) {
  const date = inlineText(time?.dateTime);
  const zone = inlineText(time?.timeZone) || 'time zone not given';
  return date ? `${date} (${zone})` : '';
}

// A missing count is different from an explicit zero (#575).
function memberCount(value) {
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Format mail tips into readable markdown
 *
 * Graph's mailTips resource reports `mailboxFull`, `deliveryRestricted` and
 * `isModerated` as booleans. The older `mailboxFullStatus`,
 * `deliveryRestriction` and `moderationStatus` shapes are still recognised.
 * @param {Array} mailTips - Array of mail tip objects from Graph API
 * @returns {{formatted: string, warningCount: number, issues: Array<{address: string, type: string}>}}
 *   `issues` lists each flagged condition per recipient, with `type` one of
 *   outOfOffice, mailboxFull, customTip, deliveryRestricted, moderated,
 *   external, externalMembers or notChecked. Every issue is also a warning
 *   in the text, so the text never shows ✓ for a recipient send-email would
 *   refuse
 */
function formatMailTips(mailTips) {
  const lines = [];
  const issues = [];
  let warningCount = 0;

  for (const tip of mailTips) {
    const email = tip.emailAddress?.address || 'Unknown';
    const tipLines = [];
    const warnings = [];
    const flag = (type) => issues.push({ address: email, type });

    // Out-of-office / automatic replies
    if (
      tip.automaticReplies?.message &&
      tip.automaticReplies.message.trim() !== ''
    ) {
      warnings.push('Out of Office');
      flag('outOfOffice');
      const reply = tip.automaticReplies;
      tipLines.push(
        `  **Out of Office**: ${codeSpan(clipText(reply.message, { units: 200 }))}`
      );
      const start = scheduleTime(reply.scheduledStartTime);
      const end = scheduleTime(reply.scheduledEndTime);
      if (start && end) tipLines.push(`  *Schedule*: ${start} → ${end}`);
      else if (start) tipLines.push(`  *Schedule*: from ${start}`);
      else if (end) tipLines.push(`  *Schedule*: until ${end}`);
    }

    // Mailbox full
    if (tip.mailboxFull === true || tip.mailboxFullStatus === true) {
      warnings.push('Mailbox Full');
      flag('mailboxFull');
      tipLines.push(
        `  **Mailbox Full**: Recipient's mailbox is full — delivery may fail`
      );
    }

    // Custom mail tip (admin-configured)
    if (tip.customMailTip) {
      warnings.push('Custom Tip');
      flag('customTip');
      tipLines.push(`  **Notice**: ${codeSpan(tip.customMailTip)}`);
    }

    // Delivery restriction
    if (
      tip.deliveryRestricted === true ||
      tip.deliveryRestriction?.isDeliveryRestricted
    ) {
      warnings.push('Delivery Restricted');
      flag('deliveryRestricted');
      tipLines.push(
        `  **Delivery Restricted**: ${inlineText(tip.deliveryRestriction?.message) || 'Cannot deliver to this recipient'}`
      );
    }

    // Moderation status
    if (
      tip.isModerated === true ||
      (tip.moderationStatus && tip.moderationStatus !== 'notModerated')
    ) {
      warnings.push('Moderated');
      flag('moderated');
      tipLines.push(
        `  **Moderated**: Messages to this recipient require approval`
      );
    }

    // Recipient scope: external, externalPartner or externalNonPartner
    if (/^external/i.test(tip.recipientScope || '')) {
      warnings.push('External');
      flag('external');
      tipLines.push(`  **External**: Recipient is outside your organisation`);
    }

    // Max message size
    if (tip.maxMessageSize && tip.maxMessageSize > 0) {
      const sizeMB = (tip.maxMessageSize / (1024 * 1024)).toFixed(1);
      tipLines.push(`  *Max message size*: ${sizeMB} MB`);
    }

    // Group member counts
    const total = memberCount(tip.totalMemberCount);
    const external = memberCount(tip.externalMemberCount);
    // Keep the send warning even if the count isn't fit to display (#575).
    if (tip.externalMemberCount > 0) {
      warnings.push('External Members');
      flag('externalMembers');
      if (external === null) tipLines.push('  Group has external members');
    }
    // Graph can return zero counts for an individual (#575).
    if (total > 0 || external > 0) {
      const detail =
        external === null ? 'external count not given' : `${external} external`;
      const members = total === null ? detail : `${total} total (${detail})`;
      tipLines.push(`  *Group members*: ${members}`);
    }

    // Graph couldn't check this recipient, so its other fields say nothing.
    if (tip.error) {
      warnings.push('Not Checked');
      flag('notChecked');
      const code = /^[A-Za-z0-9]{1,64}$/.test(tip.error.code || '')
        ? ` (${tip.error.code})`
        : '';
      tipLines.push(
        `  **Not checked**: Graph returned an error for this recipient${code}`
      );
    }

    // Asked about, but not in Graph's answer (`missingRecipients`).
    if (tip.missing) {
      warnings.push('Not Checked');
      flag('notChecked');
      tipLines.push(
        '  **Not checked**: Graph returned nothing for this recipient'
      );
    }

    // Build section for this recipient
    const statusIcon = warnings.length > 0 ? '⚠' : '✓';
    lines.push(`### ${statusIcon} ${inlineText(email)}`);

    if (warnings.length > 0) {
      lines.push(`**Warnings**: ${warnings.join(', ')}`);
      warningCount += warnings.length;
    }

    if (tipLines.length > 0) {
      lines.push(tipLines.join('\n'));
    } else {
      lines.push('  No issues detected');
    }
    lines.push('');
  }

  return { formatted: lines.join('\n'), warningCount, issues };
}

/**
 * Whether Graph returned anything actionable for a recipient: any field a
 * personal Outlook.com account leaves out. A recipientScope of `none` (or
 * none at all) says nothing.
 * @param {object} tip - One mailTips object from Graph
 * @returns {boolean}
 */
function hasTipContent(tip) {
  return Boolean(
    tip.error ||
    tip.mailboxFull ||
    tip.deliveryRestricted ||
    tip.isModerated ||
    tip.automaticReplies?.message ||
    tip.maxMessageSize ||
    tip.totalMemberCount ||
    tip.externalMemberCount ||
    tip.customMailTip ||
    (tip.recipientScope && tip.recipientScope !== 'none')
  );
}

/**
 * Requested recipients Graph's answer leaves out (#432), so nothing is known
 * about them. Addresses are compared case-insensitively and counted once.
 *
 * Graph may answer for a recipient under another address (an alias resolved
 * to the primary one), so each returned address nobody asked about accounts
 * for one unmatched recipient. If there aren't enough of those, which one is
 * missing can't be told, so every unmatched recipient is listed.
 * @param {string[]} requested - The addresses asked about
 * @param {Array<object>} mailTips - Graph's mailTips objects
 * @returns {string[]} The requested addresses that can't be accounted for
 */
function missingRecipients(requested, mailTips) {
  const asked = new Map(requested.map((a) => [a.toLowerCase(), a]));
  const answered = new Set(
    mailTips
      .map((tip) => tip.emailAddress?.address?.trim().toLowerCase())
      .filter(Boolean)
  );
  const unmatched = [...asked.keys()].filter((key) => !answered.has(key));
  const otherAddresses = [...answered].filter((key) => !asked.has(key));
  return unmatched.length > otherAddresses.length
    ? unmatched.map((key) => asked.get(key))
    : [];
}

/**
 * The addresses to check. Unlike send-email and draft, get-mail-tips also
 * takes an array, which some clients send as JSON text.
 * @param {string|string[]} recipients
 * @returns {string[]} Without blank entries
 */
function addressesToCheck(recipients) {
  let list = recipients;
  const text = typeof recipients === 'string' ? recipients.trim() : '';
  if (text.startsWith('[')) {
    try {
      list = JSON.parse(text);
    } catch {
      // Not JSON: split at its commas below
    }
  }
  return Array.isArray(list)
    ? list.map((address) => String(address).trim()).filter(Boolean)
    : splitAddresses(list);
}

/**
 * Get mail tips for specified recipients
 * @param {object} args - Tool arguments
 * @param {{prefix: string, sharedMailbox: string|null}} [mailbox] - Sending
 *   mailbox, as `resolveSendMailbox` returns it: delivery restrictions depend
 *   on the sender. Internal callers only; the tool itself always checks as
 *   the signed-in user.
 * @returns {object} - MCP response
 */
async function handleGetMailTips(
  args,
  { prefix = 'me', sharedMailbox = null } = {}
) {
  const { recipients, tipTypes } = args;

  if (!recipients || recipients.length === 0) {
    return toolError('At least one recipient email address is required.', {
      nextStep: addressNeededStep('recipients'),
    });
  }

  const recipientList = addressesToCheck(recipients);

  if (recipientList.length === 0) {
    return toolError(
      'At least one valid recipient email address is required.',
      { nextStep: addressNeededStep('recipients') }
    );
  }

  try {
    const accessToken = await ensureAuthenticated();

    const requestBody = {
      EmailAddresses: recipientList,
      MailTipsOptions: tipTypes || MAIL_TIP_TYPES.join(','),
    };

    const response = await callGraphAPI(
      accessToken,
      'POST',
      `${prefix}/getMailTips`,
      requestBody
    );

    // A missing list means the check itself failed (#432).
    const mailTips = response?.value;
    if (!Array.isArray(mailTips)) {
      return toolError(
        'Error getting mail tips: Microsoft Graph returned no mail tips list, so no recipient was checked.',
        {
          nextStep:
            'Retry the call. If it keeps failing, run `auth` with action=about to check the account.',
        }
      );
    }

    if (!sharedMailbox && mailTips.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: 'No mail tips returned. Mail Tips is M365-only — personal Outlook.com accounts return empty responses, so recipient validation is unavailable on this account.',
          },
        ],
        _meta: {
          recipientCount: 0,
          warningCount: 0,
          allEmpty: true,
          issues: [],
        },
      };
    }

    // Personal accounts can return empty tips (#432). Shared mailboxes are
    // work/school only, so always check for missing recipients there (#575).
    const allEmpty =
      !sharedMailbox && mailTips.every((tip) => !hasTipContent(tip));
    const missing = allEmpty ? [] : missingRecipients(recipientList, mailTips);
    const { formatted, warningCount, issues } = formatMailTips([
      ...mailTips,
      ...missing.map((address) => ({
        emailAddress: { address },
        missing: true,
      })),
    ]);

    let header = `# Mail Tips\n\n`;
    const notChecked = issues.filter((i) => i.type === 'notChecked').length;
    const checked = mailTips.filter((tip) => !tip.error).length;
    header += `**Recipients checked**: ${checked}\n`;
    if (notChecked > 0) header += `**Not checked**: ${notChecked}\n`;
    header += `**Warnings**: ${warningCount}\n`;
    if (allEmpty && warningCount === 0) {
      header +=
        '\n**Note**: Graph returned no actionable mail tips for any recipient. This usually means Mail Tips is not supported on the connected account (M365-only feature) — "No issues detected" below means "no warnings flagged by Graph", NOT "validated as deliverable".\n';
    }
    header += '\n';

    return {
      content: [{ type: 'text', text: header + formatted }],
      _meta: {
        recipientCount: mailTips.length,
        warningCount,
        allEmpty,
        issues,
      },
    };
  } catch (error) {
    const denied = sharedSendError(error, sharedMailbox, 'checking recipients');
    if (denied) return denied;
    return graphFailureError(error, 'Error getting mail tips', {
      sharedMailbox,
      refused: 'mail tips request',
    });
  }
}

module.exports = { handleGetMailTips, formatMailTips, MAIL_TIP_TYPES };

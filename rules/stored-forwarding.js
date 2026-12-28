/**
 * Forwarding a rule already has, against OUTLOOK_ALLOWED_RECIPIENTS. The
 * addresses in a call are checked before sign-in (`checkRuleRecipients`);
 * these are only known once the rule is read. A rule made in Outlook, or
 * before the allowlist was set, can send mail to an address that isn't on it,
 * so a call can't turn such a rule on, change what it matches or move it.
 * Turning it off, renaming it, deleting it and replacing its actions still
 * work.
 */
const {
  findBlockedRecipients,
  getRecipientAllowlist,
  isPlainAddress,
} = require('../utils/safety');
const { toolError } = require('../utils/tool-error');
const { joinNames } = require('../utils/action-fields');
const { person, quoted, settingsOf } = require('./format');
const {
  IN_OUTLOOK,
  OFF_OR_DELETE,
  REPLACES,
  blankedParams,
  toKeep,
} = require('./removals');

/** Every action that sends matching mail on, those set in Outlook included. */
const SENDS_ON = ['forwardTo', 'redirectTo', 'forwardAsAttachmentTo'];

/** A recipient as found: its address, or its name and that it has none. */
function found(recipient) {
  const who = person(recipient);
  const bare = !recipient?.emailAddress?.address && who !== '(no address)';
  return bare ? `${who} (no address)` : who;
}

/**
 * The recipients of a rule's actions that the allowlist doesn't allow, and the
 * actions without them.
 * @param {object} actions - Graph messageRuleActions
 * @returns {{named: string[], plain: boolean, allowed: object}} plain: whether
 *   each could be put on the allowlist, which takes only email addresses
 */
function splitActions(actions = {}) {
  const allowed = { ...actions };
  const named = [];
  let plain = true;
  for (const key of SENDS_ON) {
    const value = actions?.[key];
    if (value === undefined || value === null) continue;
    const list = Array.isArray(value) ? value : [value];
    const blocked = list.filter((r) => findBlockedRecipients([r]));
    if (blocked.length === 0) continue;
    named.push(`${key}: ${blocked.map(found).join(', ')}`);
    plain &&= blocked.every((r) => isPlainAddress(r?.emailAddress?.address));
    allowed[key] = list.filter((r) => !blocked.includes(r));
  }
  return { named, plain, allowed };
}

/** What a call would do to a rule that is on, in words; none when harmless. */
function widening(args, rule) {
  const { isEnabled, sequence } = args;
  return [
    isEnabled === true && rule.isEnabled !== true && 'turn it on',
    REPLACES.conditions(args) && 'change its conditions',
    REPLACES.exceptions(args) && 'change its exceptions',
    sequence && sequence !== rule.sequence && 'change its order',
  ].filter(Boolean);
}

/** How the rule can go on without the forwarding that isn't allowed. */
function withoutStep(rule, allowed) {
  const kept = settingsOf({ actions: allowed }, 'actions');
  if (kept.length === 0) {
    return `That forwarding is all the rule does. If the user wants to drop it, pass a different action with action=update, ${OFF_OR_DELETE}.`;
  }
  const { lost, args } = toKeep('actions', kept, allowed);
  return lost
    ? `If the user wants the rule without that forwarding, they can change it ${IN_OUTLOOK}. Here, passing any of the actions replaces them all, and this tool can't write these again as they are: ${lost}.`
    : `If the user wants the rule without that forwarding, use action=update with the actions it should keep, which replaces them all: ${args}.`;
}

/** What to do about settings the call blanks, which would be refused next. */
function blankedStep(args, rule, allowed) {
  const names = blankedParams(args, { ...rule, actions: allowed })
    .flatMap(({ params }) => params)
    .map((p) => `\`${p}\``);
  if (names.length === 0) return null;
  const it = names.length === 1 ? 'it' : 'them';
  return `The rule has ${joinNames(names)}, which this call sets to false or blank. An update can't switch ${it} off that way: leave ${it} out to keep ${it}, or send the rest of that section to remove ${it}.`;
}

/**
 * Refuse a call that would leave a rule on, still sending mail to an address
 * the allowlist doesn't allow, and turns it on, changes what it matches or
 * moves it. Needs only the stored rule, so it runs before any folder lookup.
 * @param {object} args - Tool arguments; for a reorder, only its `sequence`
 * @param {object} rule - The stored rule
 * @returns {object|null} MCP tool error or null
 */
function refuseStoredForwarding(args, rule) {
  if (!getRecipientAllowlist()) return null;
  // Replaced whole, by addresses that were checked before sign-in
  if (REPLACES.actions(args)) return null;
  if ((args.isEnabled ?? rule.isEnabled) === false) return null;
  const changes = widening(args, rule);
  if (changes.length === 0) return null;
  const { named, plain, allowed } = splitActions(rule.actions);
  if (named.length === 0) return null;

  const lead = args.dryRun
    ? 'DRY RUN — rule update would be refused'
    : 'Rule update refused';
  const onlyMoves = changes.length === 1 && changes[0] === 'change its order';
  return toolError(
    `${lead}: rule ${quoted(rule.displayName)} is set to send matching mail on to recipients that OUTLOOK_ALLOWED_RECIPIENTS does not allow (${named.join('; ')}), so this tool won't ${changes.join(' or ')}. Nothing was changed.`,
    {
      nextStep: [
        'Tell the user which rule and recipients these are, and let them decide. Turning the rule off, renaming it and deleting it still work here.',
        withoutStep(rule, allowed),
        onlyMoves &&
          `The user can change its order ${IN_OUTLOOK}, or it can be changed here while the rule is off, but then only Outlook can turn it on again.`,
        plain
          ? 'To allow the recipients, the user can add them to OUTLOOK_ALLOWED_RECIPIENTS in the server configuration and restart the server.'
          : `OUTLOOK_ALLOWED_RECIPIENTS takes only plain email addresses, and at least one of these isn't one, so to keep them the user has to change the rule ${IN_OUTLOOK}.`,
        blankedStep(args, rule, allowed),
      ],
    }
  );
}

module.exports = { refuseStoredForwarding };

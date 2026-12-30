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
const {
  PARAMS,
  describeWritten,
  exact,
  person,
  quoted,
  settingsOf,
  warningLines,
} = require('./format');
const {
  IN_OUTLOOK,
  OFF_OR_DELETE,
  REPLACES,
  blankedParams,
  removalStep,
  toKeep,
} = require('./removals');

/** Every action that sends matching mail on, those set in Outlook included. */
const SENDS_ON = ['forwardTo', 'redirectTo', 'forwardAsAttachmentTo'];

/**
 * A recipient as found: its address, or its name and that it has none. One in
 * a shape Graph doesn't document may hold its address elsewhere.
 */
function found(recipient) {
  const stray = [recipient, recipient?.address, recipient?.emailAddress].find(
    (value) => typeof value === 'string' && value !== ''
  );
  if (stray) return `${exact(stray)} (not stored as a recipient)`;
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

/** What a suggestion leaves out, and how to keep it; '' for nothing. */
function leftOut(names, off, allowed) {
  if (!names) return '';
  const out = settingsOf({ actions: allowed }, 'actions').filter(({ key }) =>
    off.includes(key)
  );
  const it = out.length === 1 ? 'it' : 'them';
  const { lost } = toKeep('actions', out, allowed);
  const how = lost
    ? `This tool can't add back ${lost}, so to keep that the user has to change the rule ${IN_OUTLOOK}.`
    : `To keep ${it}, add ${it} to those actions.`;
  return ` That leaves out ${names}, which the rule has and this call sets to false or blank. ${how}`;
}

/**
 * How the rule can go on without the forwarding that isn't allowed. An action
 * the call switches off is left out, and named: a client that fills in unused
 * fields may not have meant it.
 */
function withoutStep(allowed, switchedOff) {
  const off = switchedOff.flatMap((p) => PARAMS.actions[p]);
  const wanted = { ...allowed };
  for (const key of off) delete wanted[key];
  const names = joinNames(switchedOff.map((p) => `\`${p}\``));
  const kept = settingsOf({ actions: wanted }, 'actions');
  if (kept.length === 0) {
    const nothing = names
      ? `Without that forwarding, and ${names}, which this call sets to false or blank, the rule does nothing.`
      : 'That forwarding is all the rule does.';
    return `${nothing} If the user wants to drop the forwarding, pass a different action with action=update, ${OFF_OR_DELETE}.`;
  }
  const { lost, args } = toKeep('actions', kept, wanted);
  if (lost) {
    return `If the user wants the rule without that forwarding, they can change it ${IN_OUTLOOK}. Here, passing any of the actions replaces them all, and this tool can't write these again as they are: ${lost}.`;
  }
  return `If the user wants the rule without that forwarding, use action=update with the actions it should keep, which replaces them all: ${args}.${leftOut(names, off, allowed)}`;
}

/** What to do about other settings the call blanks, refused next (#540). */
function blankedStep(rule, sections) {
  const params = sections.flatMap((section) => section.params);
  if (params.length === 0) return null;
  const it = params.length === 1 ? 'it' : 'them';
  const removals = sections.map(({ section, params: going }) =>
    removalStep(rule, section, going)
  );
  return `The rule has ${joinNames(params.map((p) => `\`${p}\``))}, which this call sets to false or blank. An update can't switch ${it} off that way: leave ${it} out to keep ${it}. ${removals.join(' ')}`;
}

/** The stored recipients that aren't allowed and that a call would keep. */
function keptForwarding(args, rule) {
  // Without an allowlist nothing is checked. Actions sent replace the stored
  // ones whole, with addresses that were checked before sign-in.
  if (!getRecipientAllowlist() || REPLACES.actions(args)) return null;
  const split = splitActions(rule.actions);
  return split.named.length > 0 ? split : null;
}

/**
 * For a rule that keeps such recipients, leaves out fields that don't change.
 * @param {object} args - Tool arguments; for a reorder, only its `sequence`
 * @param {object} rule - The stored rule
 * @returns {Array<'isEnabled'|'sequence'>} The fields to leave out
 */
function alreadySo(args, rule) {
  const { isEnabled, sequence } = args;
  const fields = [
    isEnabled === true && rule.isEnabled === true && 'isEnabled',
    sequence && sequence === rule.sequence && 'sequence',
  ].filter(Boolean);
  return fields.length > 0 && keptForwarding(args, rule) ? fields : [];
}

/** "Rule "Ops" is already on", for the fields left out. */
function alreadyText(rule, fields) {
  const state = {
    isEnabled: 'is already on',
    sequence: `already has sequence ${rule.sequence}`,
  };
  return `Rule ${quoted(rule.displayName)} ${fields.map((f) => state[f]).join(' and ')}`;
}

/** The result when that leaves nothing to send: the rule as it was read. */
function nothingToSend(rule, fields) {
  const text = [
    `${alreadyText(rule, fields)}, so nothing was sent or changed.`,
    ...warningLines(rule, rule),
    describeWritten({ rule, returned: true }),
  ].join('\n\n');
  return { content: [{ type: 'text', text }] };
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
  if ((args.isEnabled ?? rule.isEnabled) === false) return null;
  const changes = widening(args, rule);
  if (changes.length === 0) return null;
  const kept = keptForwarding(args, rule);
  if (!kept) return null;
  const { named, plain, allowed } = kept;
  const blanked = blankedParams(args, { ...rule, actions: allowed });
  const inActions = ({ section }) => section === 'actions';
  const switchedOff = blanked.filter(inActions).flatMap((s) => s.params);

  const lead = args.dryRun
    ? 'DRY RUN — rule update would be refused'
    : 'Rule update refused';
  const onlyMoves = changes.length === 1 && changes[0] === 'change its order';
  return toolError(
    `${lead}: rule ${quoted(rule.displayName)} is set to send matching mail on to recipients that OUTLOOK_ALLOWED_RECIPIENTS does not allow (${named.join('; ')}), so this tool won't ${changes.join(' or ')}. Nothing was changed.`,
    {
      nextStep: [
        'Tell the user which rule and recipients these are, and let them decide. Turning the rule off, renaming it and deleting it still work here.',
        withoutStep(allowed, switchedOff),
        onlyMoves &&
          `The user can change its order ${IN_OUTLOOK}, or it can be changed here while the rule is off, but then only Outlook can turn it on again.`,
        plain
          ? 'To allow the recipients, the user can add them to OUTLOOK_ALLOWED_RECIPIENTS in the server configuration and restart the server.'
          : `OUTLOOK_ALLOWED_RECIPIENTS takes only plain email addresses, and at least one of these isn't stored as one, so to keep them the user has to change the rule ${IN_OUTLOOK}.`,
        blankedStep(
          rule,
          blanked.filter((section) => !inActions(section))
        ),
      ],
    }
  );
}

module.exports = {
  alreadySo,
  alreadyText,
  nothingToSend,
  refuseStoredForwarding,
};

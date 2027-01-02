/**
 * An update that sets something the rule has to `false` or a blank (#540).
 * Each section is replaced whole or left alone, so that can't switch one
 * setting off. Ignoring it could turn on a rule that still deletes; where the
 * rule has no such setting, it is only a client filling in unused fields.
 */
const { findBlockedRecipients } = require('../utils/safety');
const { toolError } = require('../utils/tool-error');
const { joinNames } = require('../utils/action-fields');
const { encodedList } = require('../utils/schema-coerce');
const { PARAMS, paramFor, quoted, settingsOf } = require('./format');
const {
  buildExceptions,
  hasAnyAction,
  hasAnyCondition,
} = require('./rule-builder');

/** Whether the call replaces a section, which removes the rest of it. */
const REPLACES = {
  conditions: hasAnyCondition,
  actions: hasAnyAction,
  exceptions: (args) =>
    Object.keys(buildExceptions(args).exceptions).length > 0,
};

const IN_OUTLOOK = 'in Outlook (Settings > Mail > Rules)';
const OFF_OR_DELETE =
  'turn the rule off (pass only `isEnabled: false`) or delete it (action=delete)';
/** What to do when nothing of a section would be left. */
const LAST_ONE = {
  conditions: `without one the rule would apply to every incoming message: pass a different condition, ${OFF_OR_DELETE}`,
  actions: `a rule needs one: pass a different action, ${OFF_OR_DELETE}`,
  exceptions: `this tool can't remove the last one: the user can, ${IN_OUTLOOK}`,
};

/**
 * A stored setting as the argument that writes it again, or null when none
 * does, when it would come out changed (a comma splits text in two), or when
 * it sends mail to an address the recipient allowlist refuses in a call.
 */
function asArgument(section, key, value) {
  const param = paramFor(section, key);
  if (!param) return null;
  if (!Array.isArray(value)) {
    return `${param}: ${value === true ? value : quoted(value)}`;
  }
  const sendsOn = section === 'actions' && value.some((v) => v?.emailAddress);
  if (sendsOn && findBlockedRecipients(value)) return null;
  const items = value.map((v) => v?.emailAddress?.address ?? v);
  const survives = (item) =>
    typeof item === 'string' &&
    item !== '' &&
    item === item.trim() &&
    !item.includes(',');
  const text = items.join(', ');
  // Text such as `["x"]` is refused in a call, as a list sent as JSON.
  return items.every(survives) && !encodedList(text, param)
    ? `${param}: ${quoted(text)}`
    : null;
}

/**
 * How to send a section again with only `kept` in it.
 * @param {string} section
 * @param {Array<{key: string, text: string|null}>} kept - From `settingsOf`
 * @param {object} held - The section's values
 * @returns {{lost: string}|{args: string}} args: the arguments to pass; lost:
 *   the settings no argument can write again as they are
 */
function toKeep(section, kept, held) {
  const lost = kept.filter(({ key }) => !asArgument(section, key, held[key]));
  return lost.length > 0
    ? { lost: lost.map(({ key, text }) => text || key).join('; ') }
    : {
        args: kept
          .map(({ key }) => asArgument(section, key, held[key]))
          .join(', '),
      };
}

/** How to remove `params` from one section of the rule. */
function removalStep(rule, section, params) {
  const names = joinNames(params.map((p) => `\`${p}\``));
  const going = params.flatMap((p) => PARAMS[section][p]);
  const kept = settingsOf(rule, section).filter(
    ({ key }) => !going.includes(key)
  );
  const one = params.length === 1;
  if (kept.length === 0) {
    const noun = one ? section.slice(0, -1) : section;
    return `${names} ${one ? 'is' : 'are'} the rule's only ${noun}, and ${LAST_ONE[section]}.`;
  }
  const { lost, args } = toKeep(section, kept, rule[section]);
  return lost
    ? `To remove ${names}, the user can change the rule ${IN_OUTLOOK}. Here, passing any of the ${section} replaces them all, and this tool can't write these again as they are: ${lost}.`
    : `To remove ${names}, pass the ${section} the rule should keep, which replaces them all: ${args}.`;
}

/**
 * The arguments that set to `false` or a blank something the rule has, by
 * section, without the sections the call replaces anyway.
 * @param {object} args - Tool arguments
 * @param {object} rule - The stored rule
 * @returns {Array<{section: string, params: string[], has: string[]}>} has:
 *   what the rule has for each of `params`, in words
 */
function blankedParams(args, rule) {
  return Object.entries(PARAMS)
    .filter(([section]) => !REPLACES[section](args))
    .map(([section, table]) => {
      const held = settingsOf(rule, section);
      const blanked = Object.keys(table)
        .filter((param) => args[param] === false || args[param] === '')
        .map((param) => ({
          param,
          found: held.filter(({ key }) => table[param].includes(key)),
        }))
        .filter(({ found }) => found.length > 0);
      return {
        section,
        params: blanked.map(({ param }) => param),
        has: blanked.map(({ param, found }) => {
          const words = found.map(({ key, text }) => text || key).join('; ');
          return `\`${param}: ${JSON.stringify(args[param])}\` (${words})`;
        }),
      };
    })
    .filter(({ params }) => params.length > 0);
}

/**
 * Refuse an update that sets to `false` or a blank something the rule has,
 * unless it replaces that section anyway, else null.
 * @param {object} args - Tool arguments
 * @param {object} rule - The stored rule
 * @returns {object|null} MCP tool error or null
 */
function refuseRemovals(args, rule) {
  const blanked = blankedParams(args, rule);
  if (blanked.length === 0) return null;

  const lead = args.dryRun
    ? 'DRY RUN — rule update would be refused'
    : 'Rule update refused';
  const names = blanked.flatMap(({ params }) => params).map((p) => `\`${p}\``);
  const it = names.length === 1 ? 'it' : 'them';
  return toolError(
    `${lead}: rule ${quoted(rule.displayName)} has what this call sets to false or blank, and an update can't switch ${it} off that way: ${blanked.flatMap(({ has }) => has).join(', ')}. Nothing was changed.`,
    {
      nextStep: [
        `To keep ${it}, leave ${joinNames(names)} out (or send null) and retry.`,
        ...blanked.map(({ section, params }) =>
          removalStep(rule, section, params)
        ),
      ],
    }
  );
}

module.exports = {
  IN_OUTLOOK,
  OFF_OR_DELETE,
  REPLACES,
  blankedParams,
  refuseRemovals,
  removalStep,
  toKeep,
};

/**
 * An update that sets something the rule has to `false` or a blank (#540).
 * Each section is replaced whole or left alone, so that can't switch one
 * setting off. Ignoring it could turn on a rule that still deletes; where the
 * rule has no such setting, it is only a client filling in unused fields.
 */
const { toolError } = require('../utils/tool-error');
const { joinNames } = require('../utils/action-fields');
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
 * does, or when it would come out changed: a comma splits text in two.
 */
function asArgument(section, key, value) {
  const param = paramFor(section, key);
  if (!param) return null;
  if (!Array.isArray(value)) {
    return `${param}: ${value === true ? value : quoted(value)}`;
  }
  const items = value.map((v) => v?.emailAddress?.address ?? v);
  const survives = (item) =>
    typeof item === 'string' &&
    item !== '' &&
    item === item.trim() &&
    !item.includes(',');
  return items.every(survives) ? `${param}: ${quoted(items.join(', '))}` : null;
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
  const lost = kept.filter(
    ({ key }) => !asArgument(section, key, rule[section][key])
  );
  if (lost.length > 0) {
    return `To remove ${names}, the user can change the rule ${IN_OUTLOOK}. Here, passing any of the ${section} replaces them all, and this tool can't write these again as they are: ${lost.map(({ key, text }) => text || key).join('; ')}.`;
  }
  const args = kept.map(({ key }) =>
    asArgument(section, key, rule[section][key])
  );
  return `To remove ${names}, pass the ${section} the rule should keep, which replaces them all: ${args.join(', ')}.`;
}

/**
 * Refuse an update that sets to `false` or a blank something the rule has,
 * unless it replaces that section anyway, else null.
 * @param {object} args - Tool arguments
 * @param {object} rule - The stored rule
 * @returns {object|null} MCP tool error or null
 */
function refuseRemovals(args, rule) {
  const has = [];
  const steps = [];
  for (const [section, params] of Object.entries(PARAMS)) {
    if (REPLACES[section](args)) continue;
    const held = settingsOf(rule, section);
    const off = Object.keys(params).filter((param) => {
      const given = args[param] === false || args[param] === '';
      const found = given
        ? held.filter(({ key }) => params[param].includes(key))
        : [];
      if (found.length === 0) return false;
      const words = found.map(({ key, text }) => text || key).join('; ');
      has.push(`\`${param}: ${JSON.stringify(args[param])}\` (${words})`);
      return true;
    });
    if (off.length > 0) {
      steps.push({ off, text: removalStep(rule, section, off) });
    }
  }
  if (has.length === 0) return null;

  const lead = args.dryRun
    ? 'DRY RUN — rule update would be refused'
    : 'Rule update refused';
  const names = steps.flatMap(({ off }) => off).map((p) => `\`${p}\``);
  const it = names.length === 1 ? 'it' : 'them';
  return toolError(
    `${lead}: rule ${quoted(rule.displayName)} has what this call sets to false or blank, and an update can't switch ${it} off that way: ${has.join(', ')}. Nothing was changed.`,
    {
      nextStep: [
        `To keep ${it}, leave ${joinNames(names)} out (or send null) and retry.`,
        ...steps.map(({ text }) => text),
      ],
    }
  );
}

module.exports = { refuseRemovals };

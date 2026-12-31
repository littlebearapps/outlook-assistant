#!/usr/bin/env node
/**
 * Copy the risk-class map (utils/risk-classes.js) into the plugin, which
 * can't load repo code at run time:
 *   - plugins/outlook-assistant/hooks/risk-map.json, read by the hook
 *     (hooks/outlook-gate.js) to classify each call. `text` lists each tool's
 *     free-text parameters, from its schema: there the server takes 0 and
 *     false as left out, so the hook does too. `objects` lists the parameters
 *     that can take an object and `objectItems` the lists of objects. `fields`
 *     lists what each action takes for tools that flag another action’s fields
 *   - the risk table in the skill's SKILL.md, between the
 *   `<!-- risk-table:start -->` and `<!-- risk-table:end -->` markers
 *   - the Hermes Agent guard plugin (plugins/outlook-assistant-guard), which
 *     is installed on its own and so can't reach the plugin above: copies of
 *     hooks/outlook-gate.js and hooks/risk-map.json, and system-prompt.md
 *     built from the server's hard rules (utils/server-instructions.js)
 *
 * Run it after any change to utils/risk-classes.js, a tool's parameters, the
 * fields an action takes, the hook or the hard rules;
 * test/plugin-hooks.test.js fails while any copy is stale.
 *
 * Usage: node scripts/sync-risk-map.js [--check]
 *   --check  exit 1 if any file is out of sync, without writing
 */
const fs = require('fs');
const path = require('path');
const {
  DRY_RUN_ACTIONS,
  RISK_CLASSES,
  TOOL_RISK,
} = require('../utils/risk-classes');
const { HARD_RULES } = require('../utils/server-instructions');
const { TOOLS } = require('../tools');
const { DISPATCH_FIELDS } = require('../utils/action-fields');
const { DRAFT_ACTION_FIELDS } = require('../email/draft-fields');
const { EVENT_ACTION_FIELDS } = require('../calendar/event-fields');
const { SETTINGS_ACTION_FIELDS } = require('../settings/action-fields');
const { takesFreeText } = require('../utils/schema-coerce');
const { objectFields } = require('../utils/without-nulls');

const root = path.join(__dirname, '..');
const PLUGIN = path.join(root, 'plugins', 'outlook-assistant');
const RISK_MAP = path.join(PLUGIN, 'hooks', 'risk-map.json');
const SKILL = path.join(
  PLUGIN,
  'skills',
  'using-outlook-assistant',
  'SKILL.md'
);
const GATE = path.join(PLUGIN, 'hooks', 'outlook-gate.js');
const GUARD = path.join(root, 'plugins', 'outlook-assistant-guard');
const GUARD_GATE = path.join(GUARD, 'hooks', 'outlook-gate.js');
const GUARD_RISK_MAP = path.join(GUARD, 'hooks', 'risk-map.json');
const GUARD_PROMPT = path.join(GUARD, 'system-prompt.md');
const START = '<!-- risk-table:start -->';
const END = '<!-- risk-table:end -->';

/** Which fields each action takes, for the tools whose stray ones the hook names. */
const ACTION_FIELDS = Object.fromEntries(
  [
    DRAFT_ACTION_FIELDS,
    EVENT_ACTION_FIELDS,
    SETTINGS_ACTION_FIELDS,
    ...DISPATCH_FIELDS,
  ].map(({ tool, common, actions, defaults }) => [
    tool,
    { common, actions, ...(defaults && { defaults }) },
  ])
);

/** The hook's copy of the map: only the fields the hook reads. */
function riskMap() {
  const tools = {};
  for (const [name, entry] of Object.entries(TOOL_RISK)) {
    const { inputSchema } = TOOLS.find((t) => t.name === name);
    const { properties } = inputSchema;
    const objectItems = objectFields(inputSchema, true);
    tools[name] = {
      ...(entry.actions
        ? { actions: entry.actions }
        : { default: entry.default }),
      ...(entry.defaultAction && { defaultAction: entry.defaultAction }),
      ...(entry.untrustedContent && { untrustedContent: true }),
      ...(DRY_RUN_ACTIONS[name] && { dryRun: DRY_RUN_ACTIONS[name] }),
      ...(ACTION_FIELDS[name] && { fields: ACTION_FIELDS[name] }),
      objects: objectFields(inputSchema),
      ...(objectItems.length && { objectItems }),
      text: Object.keys(properties).filter((p) => takesFreeText(properties[p])),
    };
  }
  return {
    $comment:
      'Generated from utils/risk-classes.js and the tool schemas by scripts/sync-risk-map.js. Do not edit by hand.',
    tools,
  };
}

/** The skill's risk table: one row per tool, actions grouped by class. */
function riskTable() {
  const rows = Object.entries(TOOL_RISK).map(([name, entry]) => {
    const cells = RISK_CLASSES.map((riskClass) => {
      if (!entry.actions) return entry.default === riskClass ? 'all' : '';
      return Object.entries(entry.actions)
        .filter(([, c]) => c === riskClass)
        .map(([action]) => action)
        .join(', ');
    });
    return `| \`${name}\` | ${cells.join(' | ')} |`;
  });
  return [
    `| Tool | ${RISK_CLASSES.join(' | ')} |`,
    `|---|${RISK_CLASSES.map(() => '---').join('|')}|`,
    ...rows,
  ].join('\n');
}

/**
 * The guard's system-prompt section. Hermes ignores the server's
 * `instructions` and lists plugin skills only when asked, so this carries the
 * hard rules and points at the skill. Hermes charges it on every turn and
 * caps it at 4,000 characters.
 */
function systemPrompt() {
  const paragraphs = [
    'Outlook Assistant (Microsoft Outlook mail, calendar and contacts; its tools are named like mcp__outlook__send_email) acts on the user’s real mailbox.',
    HARD_RULES,
    'Before your first Outlook tool call, call skills_list and read the using-outlook-assistant skill with skill_view: it says who each send, reply-all, invitation or cancellation reaches and what each delete loses.',
    'Calls that reach other people, delete something or keep acting wait for the user’s approval. If one is blocked or denied, tell the user; don’t retry it or reach the same result another way.',
  ];
  return `${paragraphs.join('\n\n')}\n`;
}

async function format(filePath, text) {
  const prettier = await import('prettier');
  const options = await prettier.resolveConfig(filePath);
  return prettier.format(text, { ...options, filepath: filePath });
}

async function main() {
  const check = process.argv.includes('--check');
  const skill = fs.readFileSync(SKILL, 'utf8');
  const start = skill.indexOf(START);
  const end = skill.indexOf(END);
  if (start === -1 || end < start) {
    throw new Error(`${SKILL} is missing the ${START} … ${END} markers`);
  }

  const riskMapText = await format(RISK_MAP, JSON.stringify(riskMap()));
  const wanted = {
    [RISK_MAP]: riskMapText,
    [GUARD_RISK_MAP]: riskMapText,
    [GUARD_GATE]: fs.readFileSync(GATE, 'utf8'),
    [GUARD_PROMPT]: systemPrompt(),
    [SKILL]: await format(
      SKILL,
      `${skill.slice(0, start)}${START}\n\n${riskTable()}\n\n${skill.slice(end)}`
    ),
  };

  const stale = [];
  for (const [file, text] of Object.entries(wanted)) {
    const current = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (current === text) continue;
    stale.push(path.relative(root, file));
    if (!check) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
  }

  if (check && stale.length) {
    console.error(
      `Out of sync with utils/risk-classes.js, the tool schemas, utils/server-instructions.js or the hook: ${stale.join(', ')}`
    );
    console.error('Run: node scripts/sync-risk-map.js');
    process.exit(1);
  }
  if (!check) {
    console.log(
      stale.length ? `Updated ${stale.join(', ')}` : 'Risk map already in sync'
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

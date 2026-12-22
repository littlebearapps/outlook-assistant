/**
 * The Hermes Agent guard (#310) must ask about exactly the calls the plugin's
 * hook asks about, in the same words. This compares the two in process, for
 * every tool and action in the server's risk map and at every confirmation
 * level, malformed arguments included. The guard's copy of the gate is the
 * one under test; test/hermes/test_guard.py repeats the comparison through
 * the guard's Python side, as Hermes runs it.
 */
const { TOOL_RISK } = require('../utils/risk-classes');
const hook = require('../plugins/outlook-assistant/hooks/outlook-gate');
const guard = require('../plugins/outlook-assistant-guard/hooks/outlook-gate');
const { objects, raw } = require('./fixtures/hermes-parity-args.json');

const LEVELS = ['outward', 'all-writes', 'off', 'sometimes', undefined];

const ACTIONS = Object.entries(TOOL_RISK).flatMap(([tool, entry]) =>
  Object.keys(entry.actions ?? { '(no action)': true }).map((action) => [
    tool,
    action,
  ])
);

/** Every argument value for one action, as [label, value]. */
function argumentSets(tool, action) {
  const named = TOOL_RISK[tool].actions ? { action } : {};
  return [
    ...Object.entries(objects).map(([label, args]) => [
      label,
      { ...named, ...args },
    ]),
    ...raw.map((value) => [
      JSON.stringify(value),
      JSON.parse(JSON.stringify(value).replaceAll('$ACTION', action)),
    ]),
  ];
}

const run = (gate, client, event, toolName, toolInput, level) =>
  gate.handle(
    JSON.stringify({
      hook_event_name: event,
      tool_name: toolName,
      tool_input: toolInput,
    }),
    event,
    level === undefined ? {} : { OUTLOOK_CONFIRM_LEVEL: level },
    client
  );

const claudeName = (tool) => `mcp__plugin_outlook-assistant_outlook__${tool}`;
const hermesName = (tool) => `mcp__outlook__${tool.replaceAll('-', '_')}`;

describe('the Hermes guard answers as the plugin’s hook does', () => {
  test.each(ACTIONS)('%s %s', (tool, action) => {
    for (const [label, input] of argumentSets(tool, action)) {
      for (const level of LEVELS) {
        const call = { tool, action, label, level };
        const expected = run(
          hook,
          'claude',
          'PreToolUse',
          claudeName(tool),
          input,
          level
        );
        const actual = run(
          guard,
          'hermes',
          'PreToolUse',
          hermesName(tool),
          input,
          level
        );
        expect({
          ...call,
          asks: 'action' in actual,
          reason: actual.message,
        }).toEqual({
          ...call,
          asks: expected !== null,
          reason: expected?.hookSpecificOutput.permissionDecisionReason,
        });
        if (actual.action) {
          expect(actual.action).toBe('approve');
          expect(actual.rule_key).toMatch(/^outlook:[a-z-]+:[0-9a-f]{16}$/);
        }
      }
    }
  });

  test('the samples make every high-risk action ask, and some calls pass', () => {
    // Guards the comparison itself: two gates that never ask would also agree.
    const answers = ACTIONS.map(([tool, action]) => {
      const entry = TOOL_RISK[tool];
      const riskClass = entry.actions?.[action] ?? entry.default;
      const input = entry.actions ? { action } : {};
      const out = run(guard, 'hermes', 'PreToolUse', hermesName(tool), input);
      return [riskClass, 'action' in out];
    });
    for (const [riskClass, asks] of answers) {
      if (['outward', 'destructive', 'persistent'].includes(riskClass)) {
        expect(asks).toBe(true);
      }
      if (riskClass === 'read') expect(asks).toBe(false);
    }
    expect(new Set(answers.map(([, asks]) => asks))).toEqual(
      new Set([true, false])
    );
  });

  test.each(Object.keys(TOOL_RISK))('the note after %s', (tool) => {
    const expected = run(hook, 'claude', 'PostToolUse', claudeName(tool), {});
    const actual = run(guard, 'hermes', 'PostToolUse', hermesName(tool), {});
    expect(actual.note).toBe(expected?.hookSpecificOutput.additionalContext);
  });
});

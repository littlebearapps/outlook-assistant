/**
 * The plugin hook runs on its own, without the server's code, so it cuts text
 * itself (#529). Its answer is JSON that the client parses: half an emoji in a
 * reason makes a strict parser refuse the answer, and with it the question to
 * the user.
 */
jest.setTimeout(60_000);

const { spawnSync } = require('child_process');
const path = require('path');

const GATES = {
  'the plugin': 'outlook-assistant',
  'the Hermes guard': 'outlook-assistant-guard',
};
const gatePath = (folder) =>
  path.join(__dirname, '..', 'plugins', folder, 'hooks', 'outlook-gate.js');

const LONE = /\p{Surrogate}/u;

const reasonFor = (gate, input) =>
  gate.handle(
    JSON.stringify({
      tool_name: 'mcp__plugin_outlook-assistant_outlook__send-email',
      tool_input: { to: 'ann@example.com', subject: 's', ...input },
    }),
    'PreToolUse',
    {}
  ).hookSpecificOutput.permissionDecisionReason;

describe.each(Object.entries(GATES))('%s', (_name, folder) => {
  const gate = require(gatePath(folder));

  test.each(['subject', 'to'])(
    'a long %s is cut between characters',
    (field) => {
      // The start is cut at 50 and the end at 20 from the last.
      for (let at = 47; at <= 52; at += 1) {
        for (let tail = 17; tail <= 22; tail += 1) {
          const text = `${'a'.repeat(at)}😀${'b'.repeat(40)}😀${'c'.repeat(tail)}`;
          const reason = reasonFor(gate, { [field]: text });
          expect(reason).toContain(`(${text.length} characters)`);
          expect(LONE.test(reason)).toBe(false);
          expect(reason).not.toContain('\ufffd');
        }
      }
    }
  );

  test('the name of an unknown tool is cut between characters', () => {
    for (let at = 74; at <= 80; at += 1) {
      const answer = gate.preToolUse(
        {
          tool_name: `mcp__plugin_outlook-assistant_outlook__${'a'.repeat(at)}😀bbbb`,
          tool_input: {},
        },
        {}
      );
      const reason = answer.hookSpecificOutput.permissionDecisionReason;
      expect(reason).toContain('a'.repeat(74));
      expect(LONE.test(reason)).toBe(false);
      expect(reason).not.toContain('\ufffd');
    }
  });

  test.each(['claude', 'copilot', 'cursor', 'hermes'])(
    'what is printed for %s has no lone surrogate',
    (client) => {
      // The lone one becomes "?", which puts the emoji on the cut at 50.
      const subject = `\ud83d ${'a'.repeat(47)}😀${'b'.repeat(60)}`;
      const input = { to: 'ann@example.com', subject };
      const cursor = client === 'cursor';
      const { stdout } = spawnSync(
        process.execPath,
        [
          gatePath(folder),
          cursor ? 'beforeMCPExecution' : 'PreToolUse',
          client,
        ],
        {
          encoding: 'utf8',
          input: JSON.stringify({
            tool_name: {
              claude: 'mcp__plugin_outlook-assistant_outlook__send-email',
              copilot: 'outlook-send-email',
              cursor: 'send-email',
              hermes: 'mcp__outlook__send_email',
            }[client],
            tool_input: cursor ? JSON.stringify(input) : input,
            ...(cursor && { mcp_server_name: 'outlook' }),
          }),
        }
      );
      expect(stdout).toContain('Sends an email');
      expect(stdout).not.toMatch(/\\ud/i);
    }
  );
});

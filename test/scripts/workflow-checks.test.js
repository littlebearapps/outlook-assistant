// Run the shell GitHub runs, with only local stand-ins on PATH (#555).
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function shellStep(file, name) {
  const lines = fs
    .readFileSync(path.join(__dirname, '../../.github/workflows', file), 'utf8')
    .split('\n');
  const step = lines.indexOf(`      - name: ${name}`);
  const start = lines.findIndex(
    (line, i) => i > step && line.startsWith('        run: ')
  );
  if (step < 0 || start < 0) throw new Error(`Missing step: ${name}`);
  const script = lines[start].slice('        run: '.length);
  if (script !== '|') return script;

  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() && !line.startsWith('          ')) break;
    body.push(line.slice(10));
  }
  return body.join('\n');
}

let bin;
beforeAll(() => {
  bin = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-workflows-'));
  const fake = (name, script) =>
    fs.writeFileSync(path.join(bin, name), `#!/bin/bash\n${script}\n`, {
      mode: 0o700,
    });
  fake('docker', 'printf "%s" "$OUTPUT"; exit "$STATUS"');
  fake('jq', 'echo "{}"; exit "$STATUS"');
  fake('curl', 'echo called >&2; echo 204');
});

afterAll(() => fs.rmSync(bin, { recursive: true, force: true }));

function run(script, status, output = '') {
  return spawnSync('/bin/bash', ['-ec', script], {
    encoding: 'utf8',
    env: {
      PATH: bin,
      RUNNER_TEMP: bin,
      OUTPUT: output,
      STATUS: String(status),
    },
  });
}

describe('Docker image user', () => {
  const check = shellStep('ci.yml', "Check the image doesn't run as root");

  test('prints a non-root user ID', () => {
    const result = run(check, 0, '1000');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('1000');
  });

  test.each(['0', '00', '', 'node', '-1', '1.5'])('refuses %j', (output) => {
    expect(run(check, 0, output).status).toBe(1);
  });

  test.each(['', '1000'])(
    'fails if docker exits 1 after printing %j',
    (output) => {
      expect(run(check, 1, output).status).toBe(1);
    }
  );
});

describe('Website notification', () => {
  const notify = shellStep('notify-website.yml', 'Trigger website rebuild');

  test('stops before curl if jq fails', () => {
    const result = run(notify, 1);
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain('called');
  });

  test('accepts a successful dispatch', () => {
    const result = run(notify, 0);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('called');
  });
});

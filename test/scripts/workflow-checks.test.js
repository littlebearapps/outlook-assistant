// Run the shell GitHub runs, with only local stand-ins on PATH (#555).
jest.setTimeout(60_000);

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { version } = require('../../package.json');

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
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  fake('gh', 'echo "[]"');
  fake(
    'git',
    `ref="refs/tags/v$VERSION"
    case "$*" in
      "rev-parse HEAD") echo "${'a'.repeat(40)}" ;;
      "ls-remote --tags origin $ref"|"ls-remote --tags origin $ref $ref^{}")
        printf '%s\\t%s\\n' "${'b'.repeat(40)}" "$ref"
        if [ "$5" ]; then printf '%s\\t%s\\n' "$OUTPUT" "$5"; fi ;;
      "merge-base --is-ancestor HEAD refs/remotes/origin/main") exit "$STATUS" ;;
      *) exit 2 ;;
    esac`
  );
});

afterAll(() => fs.rmSync(bin, { recursive: true, force: true }));

function run(script, status, output = '') {
  const file = path.join(bin, 'github-output');
  fs.writeFileSync(file, '');
  const result = spawnSync('/bin/bash', ['-ec', script], {
    encoding: 'utf8',
    env: {
      PATH: bin,
      RUNNER_TEMP: bin,
      OUTPUT: output,
      STATUS: String(status),
      VERSION: version,
      REF: `refs/tags/v${version}`,
      GITHUB_OUTPUT: file,
    },
  });
  return { ...result, outputs: fs.readFileSync(file, 'utf8') };
}

describe('Release commits (#557)', () => {
  const plan = shellStep('auto-tag.yml', 'Check what this release still needs');
  const publish = shellStep('publish.yml', 'Read version and check the ref');

  test('a re-run checks the peeled tag against HEAD before resuming', () => {
    const result = run(plan, 0, 'a'.repeat(40));
    expect(result.status).toBe(0);
    expect(result.outputs).toBe(
      'create_tag=false\ncreate_release=true\ndispatch_publish=true\n'
    );
    const wrong = run(plan, 0, 'c'.repeat(40));
    expect(wrong.status).toBe(1);
    expect(wrong.outputs).toBe('');
    expect(wrong.stderr).toContain('c'.repeat(40));
  });

  test('publish requires main to contain the tagged commit', () => {
    expect(run(publish, 0).status).toBe(0);
    const wrong = run(publish, 1);
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain('main');
    expect(wrong.outputs).toBe('');
  });
});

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

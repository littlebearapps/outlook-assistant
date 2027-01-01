// Run the shell GitHub runs, with only local stand-ins on PATH (#555).
jest.setTimeout(60_000);

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { version } = require('../../package.json');

const MERGE = 'a'.repeat(40);
const INNER = 'c'.repeat(40);
const OLDER = 'd'.repeat(40);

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
  fs.symlinkSync('/usr/bin/grep', path.join(bin, 'grep'));
  fake(
    'gh',
    `if [[ "$1" == run && "$*" == *headSha* ]]; then
    echo "$RUNS"
  else
    echo "[]"
  fi`
  );
  fake(
    'git',
    `ref="refs/tags/v$VERSION"
    case "$*" in
      "rev-parse HEAD") echo "$HEAD_SHA"; exit "$PARSE_STATUS" ;;
      "ls-remote --tags origin $ref"|"ls-remote --tags origin $ref $ref^{}")
        printf '%s\\t%s\\n' "${'b'.repeat(40)}" "$ref"
        if [ "$5" ]; then printf '%s\\t%s\\n' "$OUTPUT" "$5"; fi ;;
      "merge-base --is-ancestor HEAD refs/remotes/origin/main")
        [[ "$HEAD_SHA" == "${MERGE}" || "$HEAD_SHA" == "${INNER}" || "$HEAD_SHA" == "${OLDER}" ]] ;;
      "rev-list --first-parent refs/remotes/origin/main")
        printf '%s\\n' "${MERGE}" "${OLDER}"
        exit "$STATUS" ;;
      *) exit 2 ;;
    esac`
  );
});

afterAll(() => fs.rmSync(bin, { recursive: true, force: true }));

function run(script, status, output = '', extra = {}) {
  const file = path.join(bin, 'github-output');
  fs.writeFileSync(file, '');
  const result = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', script], {
    encoding: 'utf8',
    env: {
      PATH: bin,
      RUNNER_TEMP: bin,
      OUTPUT: output,
      STATUS: String(status),
      VERSION: version,
      REF: `refs/tags/v${version}`,
      GITHUB_OUTPUT: file,
      HEAD_SHA: MERGE,
      PARSE_STATUS: '0',
      RUNS: '[]',
      ...extra,
    },
  });
  return { ...result, outputs: fs.readFileSync(file, 'utf8') };
}

describe('Release commits (#557)', () => {
  const plan = shellStep('auto-tag.yml', 'Check what this release still needs');
  const publish = shellStep('publish.yml', 'Read version and check the ref');

  test('a re-run checks the peeled tag against HEAD before resuming', () => {
    const result = run(plan, 0, MERGE);
    expect(result.status).toBe(0);
    expect(result.outputs).toBe(
      'create_tag=false\ncreate_release=true\ndispatch_publish=true\n'
    );
    const wrong = run(plan, 0, INNER);
    expect(wrong.status).toBe(1);
    expect(wrong.outputs).toBe('');
    expect(wrong.stderr).toContain(INNER);
  });

  test('auto-tag checks the commit of a publish run for this tag', () => {
    const result = run(plan, 0, MERGE, {
      RUNS: JSON.stringify([{ status: 'queued', headSha: INNER }]),
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(INNER);
    expect(result.stderr).toMatch(/cancel/i);
    expect(result.outputs).toBe('');
  });

  test.each([MERGE, OLDER])('accepts a main commit %s', (head) => {
    const result = run(publish, 0, '', { HEAD_SHA: head });
    expect(result.status).toBe(0);
    expect(result.outputs).toContain(`version=${version}\n`);
  });

  test.each([
    ['unmerged', 'e'.repeat(40)],
    ['inside a merged branch', INNER],
  ])('refuses a commit %s', (_case, head) => {
    const wrong = run(publish, 0, '', { HEAD_SHA: head });
    expect(wrong.status).toBe(1);
    expect(wrong.stderr).toContain('main');
    expect(wrong.outputs).toBe('');
  });

  test.each([
    ['rev-parse', '1', 0],
    ['rev-list', '0', 1],
  ])('stops if git %s prints a match then fails', (_cmd, parse, list) => {
    const result = run(publish, list, '', { PARSE_STATUS: parse });
    expect(result.status).toBe(1);
    expect(result.outputs).toBe('');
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

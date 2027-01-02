/**
 * scripts/release-check.js decides, for auto-tag and publish, whether a push
 * changed the version and whether that version is a prerelease (#319).
 */
jest.setTimeout(60_000);

const { execFileSync } = require('child_process');
const path = require('path');
const {
  compareSemver,
  isPrerelease,
  assertReleaseRef,
  decideRelease,
  planRelease,
  pluginVersion,
} = require('../../scripts/release-check');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'release-check.js');
const COMMIT = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const run = (...args) =>
  execFileSync('node', [SCRIPT, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

describe('compareSemver', () => {
  test.each([
    ['3.14.2', '3.14.1', 1],
    ['3.14.1', '3.14.2', -1],
    ['3.14.1', '3.14.1', 0],
    ['3.15.0', '3.14.9', 1],
    ['4.0.0', '3.99.99', 1],
    ['3.10.0', '3.9.0', 1], // numeric, not string, order
    ['3.15.0', '3.15.0-rc.1', 1], // a release outranks its prereleases
    ['3.15.0-rc.2', '3.15.0-rc.1', 1],
    ['3.15.0-rc.10', '3.15.0-rc.9', 1], // numeric identifiers
    ['3.15.0-rc.1', '3.15.0-beta.9', 1], // alphanumeric, ASCII order
    ['3.15.0-alpha', '3.15.0-alpha.1', -1], // fewer identifiers sort first
    ['3.15.0-1', '3.15.0-alpha', -1], // numeric before alphanumeric
    ['3.14.2+build.5', '3.14.2', 0], // build metadata is ignored
  ])('%s vs %s → %i', (a, b, expected) => {
    expect(Math.sign(compareSemver(a, b))).toBe(expected);
  });

  test('throws on a version that is not semver', () => {
    expect(() => compareSemver('3.14', '3.14.1')).toThrow(/not a semver/);
  });
});

describe('isPrerelease', () => {
  test.each([
    ['3.15.0-rc.1', true],
    ['3.15.0-0', true],
    ['3.15.0', false],
    ['3.15.0+build-7', false], // a hyphen in build metadata isn't a prerelease
  ])('%s → %s', (version, expected) => {
    expect(isPrerelease(version)).toBe(expected);
  });
});

describe('decideRelease', () => {
  test('a higher version is a release', () => {
    expect(decideRelease('3.14.1', '3.14.2')).toEqual({
      changed: true,
      prerelease: false,
      reason: 'version raised: 3.14.1 → 3.14.2',
    });
  });

  test('a prerelease is a release, flagged as a prerelease', () => {
    expect(decideRelease('3.14.2', '3.15.0-rc.1')).toMatchObject({
      changed: true,
      prerelease: true,
    });
  });

  test('an unchanged version is not', () => {
    expect(decideRelease('3.14.2', '3.14.2')).toMatchObject({
      changed: false,
    });
  });

  // A force push can move main back to an older version; publishing that
  // would make npm `latest` point backwards.
  test('a lower version is not, and says why', () => {
    expect(decideRelease('3.15.0', '3.14.2')).toEqual({
      changed: false,
      prerelease: false,
      reason: 'version went down (3.15.0 → 3.14.2); not tagging',
    });
  });

  // No previous version: the first push of a branch (zero before SHA) with
  // no parent commit, or a package.json that didn't exist before.
  test('no previous version is not a release', () => {
    expect(decideRelease('', '3.14.2')).toMatchObject({ changed: false });
  });

  test('an unreadable previous version is not a release', () => {
    expect(decideRelease('not-a-version', '3.14.2')).toMatchObject({
      changed: false,
    });
  });

  test('an invalid current version throws', () => {
    expect(() => decideRelease('3.14.1', 'banana')).toThrow(/not a semver/);
  });
});

// auto-tag runs one job: tag, GitHub Release, publish dispatch. Re-running it
// after a failure has to finish what is missing, whichever step failed (#455).
describe('planRelease', () => {
  const TAG = 'v3.14.4';
  const TAGGED = `${COMMIT}\trefs/tags/${TAG}`;
  const wrong = `${OTHER}\trefs/tags/${TAG}`;
  const annotated = `${wrong}\n${TAGGED}^{}`;
  const RELEASED = [{ tagName: TAG, isDraft: false }];
  const publishRun = (status, conclusion = '', headSha = COMMIT) => ({
    status,
    conclusion,
    headSha,
  });
  const plan = (facts) =>
    planRelease({
      tag: TAG,
      commit: COMMIT,
      tagRefs: '',
      releases: [],
      publishRuns: [],
      ...facts,
    });

  test('nothing done yet: every step is needed', () => {
    expect(plan({})).toMatchObject({
      createTag: true,
      createRelease: true,
      dispatchPublish: true,
    });
  });

  test('tag pushed, Release creation failed: Release and publish remain', () => {
    expect(plan({ tagRefs: TAGGED })).toMatchObject({
      createTag: false,
      createRelease: true,
      dispatchPublish: true,
    });
  });

  test('publish dispatch failed: only the dispatch remains', () => {
    expect(plan({ tagRefs: TAGGED, releases: RELEASED })).toMatchObject({
      createTag: false,
      createRelease: false,
      dispatchPublish: true,
    });
  });

  // Auto-tag creates annotated tags. Only the peeled SHA is the commit (#557).
  test.each([
    [[], true],
    [RELEASED, false],
  ])('an annotated tag resumes with releases %j', (releases, createRelease) => {
    expect(
      plan({
        tagRefs: annotated,
        releases,
        publishRuns: [publishRun('completed', 'failure')],
      })
    ).toMatchObject({ createTag: false, createRelease, dispatchPublish: true });
  });

  test.each([
    ['lightweight', wrong],
    ['annotated', `${TAGGED}\n${wrong}^{}`],
  ])('a wrong %s tag stops the release', (_kind, tagRefs) => {
    const attempt = () => plan({ tagRefs });
    for (const value of [TAG, COMMIT, OTHER]) expect(attempt).toThrow(value);
    expect(attempt).toThrow(/cancel its publish run/i);
    expect(attempt).toThrow(/delete .*only if nothing was released/i);
    expect(attempt).toThrow(/next version/i);
  });

  test.each(['', 'abc', 'z'.repeat(40), undefined])(
    'refuses release commit %j even with no tag',
    (commit) => {
      expect(() => plan({ commit })).toThrow(/commit/i);
    }
  );

  test.each([
    `abcd\trefs/tags/${TAG}`,
    `${COMMIT} refs/tags/${TAG}`,
    `${COMMIT}\trefs/tags/${TAG}\textra`,
    `${TAGGED}\nunreadable`,
    `${TAGGED}\nxyz\trefs/tags/${TAG}^{}`,
    `${wrong}\n${TAGGED}`,
    `${TAGGED}^{}`,
  ])('refuses unreadable tag refs %j', (tagRefs) => {
    expect(() => plan({ tagRefs })).toThrow(/tag ref/i);
  });

  // Deleting a wrong tag doesn't stop a run dispatched on it (#557).
  test.each(['queued', 'in_progress', 'waiting', 'pending'])(
    'a different commit still %s must be cancelled first',
    (status) => {
      const attempt = () =>
        plan({ publishRuns: [publishRun(status, '', OTHER)] });
      expect(attempt).toThrow(OTHER);
      expect(attempt).toThrow(/cancel .*first/i);
    }
  );

  test('a successful run on another commit may have taken this version', () => {
    const attempt = () =>
      plan({
        publishRuns: [
          publishRun('completed', 'success'),
          publishRun('completed', 'success', OTHER),
        ],
      });
    expect(attempt).toThrow(OTHER);
    expect(attempt).toThrow(/npm.*next version/i);
  });

  test.each(['failure', 'cancelled'])(
    'ignores a different commit that ended in %s',
    (conclusion) => {
      expect(
        plan({ publishRuns: [publishRun('completed', conclusion, OTHER)] })
      ).toMatchObject({ createTag: true, dispatchPublish: true });
    }
  );

  test.each([undefined, null, '', 'abc', 'z'.repeat(40), [COMMIT]])(
    'stops on an unreadable publish headSha %j',
    (headSha) => {
      const failed = { status: 'completed', conclusion: 'failure', headSha };
      expect(() => plan({ publishRuns: [failed] })).toThrow(/couldn't tell/i);
    }
  );

  // A successful publish run includes npm, the MCP Registry and the website.
  test('a successful publish run: nothing remains', () => {
    expect(
      plan({
        tagRefs: TAGGED,
        releases: RELEASED,
        publishRuns: [
          publishRun('completed', 'success'),
          publishRun('completed', 'failure'),
        ],
      })
    ).toMatchObject({
      createTag: false,
      createRelease: false,
      dispatchPublish: false,
    });
  });

  test.each(['queued', 'in_progress', 'pending', 'waiting'])(
    'a publish run that is %s is not dispatched twice',
    (status) => {
      expect(
        plan({
          tagRefs: TAGGED,
          releases: RELEASED,
          publishRuns: [publishRun(status)],
        })
      ).toMatchObject({ dispatchPublish: false });
    }
  );

  test.each(['failure', 'cancelled', 'timed_out', 'startup_failure'])(
    'a publish run that ended in %s is dispatched again',
    (conclusion) => {
      expect(
        plan({
          tagRefs: TAGGED,
          releases: RELEASED,
          publishRuns: [publishRun('completed', conclusion)],
        })
      ).toMatchObject({ dispatchPublish: true });
    }
  );

  test('other tags and releases, and a draft for this tag, do not count', () => {
    expect(
      plan({
        tagRefs: `${wrong}0\n${wrong}-rc.1\n${wrong}-rc.1^{}`,
        releases: [
          { tagName: 'v3.14.3', isDraft: false },
          { tagName: `${TAG}-rc.1`, isDraft: false },
          { tagName: TAG, isDraft: true },
        ],
      })
    ).toMatchObject({ createTag: true, createRelease: true });
  });

  test('says what it found', () => {
    expect(plan({ tagRefs: TAGGED, releases: RELEASED }).reasons).toEqual([
      'tag v3.14.4: already pushed',
      'GitHub Release v3.14.4: already published',
      'publish.yml: no successful or running run for v3.14.4, dispatching',
    ]);
  });

  test.each([
    ['releases', { releases: { message: 'Bad credentials' } }],
    ['publish runs', { publishRuns: null }],
  ])('throws when the %s lookup is not a list', (_name, facts) => {
    expect(() => plan(facts)).toThrow(/not a list/);
  });
});

// The marketplace serves the plugin from main, so a prerelease on main must
// not become what plugin users run (#456).
describe('pluginVersion', () => {
  const HELD = { 'plugin.json': '3.14.4', 'SKILL.md': '3.14.4' };

  test('a stable package version is the plugin version', () => {
    expect(pluginVersion('3.15.0', HELD)).toBe('3.15.0');
    // ...whatever the files hold, so a sync repairs any drift.
    expect(pluginVersion('3.15.0', { 'plugin.json': undefined })).toBe(
      '3.15.0'
    );
  });

  test('a prerelease keeps the stable version the files hold', () => {
    expect(pluginVersion('3.15.0-rc.1', HELD)).toBe('3.14.4');
    expect(pluginVersion('3.15.0-rc.2', HELD)).toBe('3.14.4');
  });

  test.each([
    ['disagree', { ...HELD, 'SKILL.md': '3.14.3' }],
    ['are missing a version', { ...HELD, 'SKILL.md': undefined }],
    [
      'hold the prerelease',
      { 'plugin.json': '3.15.0-rc.1', 'SKILL.md': '3.15.0-rc.1' },
    ],
    [
      'hold a stable version that is not out yet',
      { 'plugin.json': '3.15.0', 'SKILL.md': '3.15.0' },
    ],
    ['are not semver', { 'plugin.json': 'latest', 'SKILL.md': 'latest' }],
    ['are not there', {}],
  ])('throws, naming the files, when they %s', (_name, held) => {
    expect(() => pluginVersion('3.15.0-rc.1', held)).toThrow(
      /last stable version/
    );
    expect(() => pluginVersion('3.15.0-rc.1', held)).toThrow(
      'then run `node scripts/sync-version.js`'
    );
    for (const file of Object.keys(held)) {
      expect(() => pluginVersion('3.15.0-rc.1', held)).toThrow(file);
    }
  });
});

// publish.yml publishes whatever package.json says, so a mistyped tag or a
// dispatch on main could publish, or go green on, the wrong version (SM-REL-5).
describe('assertReleaseRef', () => {
  test.each([
    ['refs/tags/v3.14.4', '3.14.4'],
    ['refs/tags/v3.15.0-rc.1', '3.15.0-rc.1'],
  ])('%s matches %s', (ref, version) => {
    expect(() => assertReleaseRef(ref, version)).not.toThrow();
  });

  test.each([
    ['refs/heads/main', '3.14.4'],
    ['refs/heads/v3.14.4', '3.14.4'],
    ['refs/tags/v3.14.5', '3.14.4'],
    ['refs/tags/3.14.4', '3.14.4'],
    ['refs/tags/v3.14.4-rc.1', '3.14.4'],
    ['', '3.14.4'],
  ])('%s does not match %s', (ref, version) => {
    expect(() => assertReleaseRef(ref, version)).toThrow(
      `package.json is at ${version}, so publish from the tag v${version}`
    );
  });
});

describe('CLI', () => {
  test('ref exits 0 on a match and non-zero otherwise', () => {
    expect(run('ref', 'refs/tags/v3.14.4', '3.14.4')).toBe('');
    expect(() => run('ref', 'refs/heads/main', '3.14.4')).toThrow(
      /publish from the tag v3\.14\.4/
    );
  });

  test('plan prints GITHUB_OUTPUT lines', () => {
    expect(
      run(
        'plan',
        'v3.14.4',
        COMMIT,
        `${COMMIT}\trefs/tags/v3.14.4`,
        '[{"tagName":"v3.14.3","isDraft":false}]',
        '[]'
      )
    ).toBe('create_tag=false\ncreate_release=true\ndispatch_publish=true\n');
  });

  test('plan exits non-zero on a lookup it cannot read', () => {
    expect(() => run('plan', 'v3.14.4', COMMIT, '', '', '[]')).toThrow();
  });

  test('compare prints GITHUB_OUTPUT lines', () => {
    expect(run('compare', '3.14.1', '3.15.0-rc.1')).toBe(
      'changed=true\nprerelease=true\n'
    );
    expect(run('compare', '3.14.2', '3.14.2')).toBe(
      'changed=false\nprerelease=false\n'
    );
  });

  test('compare with an empty previous version reports no change', () => {
    expect(run('compare', '', '3.14.2')).toBe(
      'changed=false\nprerelease=false\n'
    );
  });

  test('prerelease prints one GITHUB_OUTPUT line', () => {
    expect(run('prerelease', '3.15.0-rc.1')).toBe('prerelease=true\n');
    expect(run('prerelease', '3.14.2')).toBe('prerelease=false\n');
  });

  test('an invalid current version exits non-zero', () => {
    expect(() => run('compare', '3.14.1', 'banana')).toThrow();
  });
});

#!/usr/bin/env node
/**
 * Release decisions for the GitHub workflows (#319), kept here so they can be
 * tested. No dependencies: auto-tag runs it before any `npm ci`.
 *
 *   node scripts/release-check.js compare <previous> <current>
 *     → "changed=true|false" and "prerelease=true|false" (GITHUB_OUTPUT lines).
 *       changed is true only when <current> is a higher semver than
 *       <previous>; a missing or unreadable <previous> means no change.
 *   node scripts/release-check.js prerelease <version>
 *     → "prerelease=true|false"
 *   node scripts/release-check.js plan <tag> <tag-refs> <releases> <publish-runs>
 *     → "create_tag", "create_release" and "dispatch_publish" (=true|false):
 *       the auto-tag steps still missing, so a re-run finishes only those (#455).
 *       <tag-refs> is `git ls-remote` output; <releases> and <publish-runs> are
 *       `gh release list` / `gh run list` JSON.
 *   node scripts/release-check.js ref <github.ref> <version>
 *     → no output; exits 1 unless the ref is the tag v<version> (#458)
 *
 * Exits 1 when <current> (or <version>) isn't a semver version, or a lookup
 * passed to `plan` isn't a JSON list.
 */

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$/;

/**
 * @param {string} version
 * @returns {{core: number[], pre: string[]}}
 * @throws {Error} When the value isn't semver
 */
function parse(version) {
  const match = SEMVER.exec(String(version ?? '').trim());
  if (!match) {
    throw new Error(`"${version}" is not a semver version`);
  }
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split('.') : [],
  };
}

/** Semver precedence of two prerelease identifiers. */
function compareIdentifier(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Number(a) - Number(b);
  if (aNum) return -1; // numeric identifiers sort before alphanumeric ones
  if (bNum) return 1;
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Semver precedence: negative, zero or positive. Build metadata is ignored.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareSemver(a, b) {
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] - right.core[i];
  }
  // A release outranks any prerelease of the same version.
  if (left.pre.length === 0 || right.pre.length === 0) {
    return right.pre.length - left.pre.length;
  }
  const length = Math.max(left.pre.length, right.pre.length);
  for (let i = 0; i < length; i++) {
    if (left.pre[i] === undefined) return -1;
    if (right.pre[i] === undefined) return 1;
    const order = compareIdentifier(left.pre[i], right.pre[i]);
    if (order !== 0) return order;
  }
  return 0;
}

/**
 * @param {string} version
 * @returns {boolean} True for a semver prerelease such as 3.15.0-rc.1
 */
function isPrerelease(version) {
  return parse(version).pre.length > 0;
}

/**
 * publish.yml publishes package.json's version, whatever ref it runs on, so
 * the ref has to be that version's tag.
 * @param {string} ref - github.ref, e.g. refs/tags/v3.14.4
 * @param {string} version - package.json's version at that ref
 * @throws {Error} When they don't match
 */
function assertReleaseRef(ref, version) {
  if (ref !== `refs/tags/v${version}`) {
    throw new Error(
      `package.json is at ${version}, so publish from the tag v${version}, not from "${ref}"`
    );
  }
}

/**
 * Whether a push that moved package.json from <previous> to <current>
 * should be tagged and released.
 * @param {string} previous - Version before the push ('' when unknown)
 * @param {string} current - Version after the push
 * @returns {{changed: boolean, prerelease: boolean, reason: string}}
 * @throws {Error} When <current> isn't semver
 */
function decideRelease(previous, current) {
  const prerelease = isPrerelease(current);
  try {
    parse(previous);
  } catch {
    return {
      changed: false,
      prerelease,
      reason: `no readable previous version ("${previous}"); not tagging`,
    };
  }
  const order = compareSemver(current, previous);
  if (order > 0) {
    return {
      changed: true,
      prerelease,
      reason: `version raised: ${previous} → ${current}`,
    };
  }
  if (order < 0) {
    return {
      changed: false,
      prerelease,
      reason: `version went down (${previous} → ${current}); not tagging`,
    };
  }
  return {
    changed: false,
    prerelease,
    reason: `no version change (${current})`,
  };
}

/**
 * Which auto-tag steps are still missing for a version. Each step has its own
 * condition: using "the tag exists" for all of them made a re-run after a
 * failed Release or dispatch go green without finishing (#455).
 *
 * publish.yml ends by dispatching notify-website.yml, so a successful run for
 * the tag means npm and the MCP Registry are done and, for a stable version,
 * the website was asked to update. npm having the version wouldn't: a later
 * step may have failed.
 * publish.yml skips what is already published, so dispatching it again after a
 * failed run is safe. Nothing here sees notify-website.yml itself fail; to
 * recover, run `gh workflow run notify-website.yml -f tag=vX`.
 * @param {object} facts
 * @param {string} facts.tag - e.g. v3.14.4
 * @param {string} facts.tagRefs - `git ls-remote --tags origin refs/tags/<tag>`
 * @param {Array<{tagName: string, isDraft: boolean}>} facts.releases
 * @param {Array<{status: string, conclusion: string}>} facts.publishRuns -
 *   publish.yml runs for this tag
 * @returns {{createTag: boolean, createRelease: boolean, dispatchPublish: boolean, reasons: string[]}}
 * @throws {Error} When a lookup isn't a list ("couldn't tell" is not "missing")
 */
function planRelease({ tag, tagRefs, releases, publishRuns }) {
  if (!Array.isArray(releases)) throw new Error('releases is not a list');
  if (!Array.isArray(publishRuns)) {
    throw new Error('publish runs is not a list');
  }
  const tagged = tagRefs
    .split('\n')
    .some((line) => line.split('\t')[1]?.trim() === `refs/tags/${tag}`);
  const released = releases.some((r) => r.tagName === tag && !r.isDraft);
  const running = publishRuns.some((r) => r.status !== 'completed');
  const published = publishRuns.some((r) => r.conclusion === 'success');

  let publishState = `no successful or running run for ${tag}, dispatching`;
  if (running) publishState = `already running for ${tag}`;
  else if (published) publishState = `already succeeded for ${tag}`;

  return {
    createTag: !tagged,
    createRelease: !released,
    dispatchPublish: !running && !published,
    reasons: [
      `tag ${tag}: ${tagged ? 'already pushed' : 'missing, creating'}`,
      `GitHub Release ${tag}: ${released ? 'already published' : 'missing, creating'}`,
      `publish.yml: ${publishState}`,
    ],
  };
}

/**
 * The version the marketplace plugin should carry and pin. The marketplaces
 * serve the plugin from main, so while package.json is at a prerelease the
 * plugin stays on the last stable version (#456), which is the one its files
 * already hold: `npm version` last wrote them at that release.
 * @param {string} packageVersion - package.json's version
 * @param {Record<string, string|undefined>} held - Version found in each
 *   place that carries one
 * @returns {string}
 * @throws {Error} At a prerelease, when the files don't all hold one stable
 *   version older than it
 */
function pluginVersion(packageVersion, held) {
  if (!isPrerelease(packageVersion)) return packageVersion;
  const versions = [...new Set(Object.values(held))];
  const [version] = versions;
  if (
    versions.length === 1 &&
    SEMVER.test(version) &&
    !isPrerelease(version) &&
    compareSemver(version, packageVersion) < 0
  ) {
    return version;
  }
  const found = Object.entries(held)
    .map(([place, value]) => `  ${place}: ${value || 'none'}`)
    .join('\n');
  throw new Error(
    `package.json is at the prerelease ${packageVersion}, so every plugin file must stay on the last stable version, but they hold:\n` +
      `${found}\nSet them all to the last released stable version, then run \`node scripts/sync-version.js\`.`
  );
}

function main(argv) {
  const [command, ...args] = argv;
  if (command === 'compare' && args.length === 2) {
    const decision = decideRelease(args[0], args[1]);
    console.error(decision.reason);
    process.stdout.write(
      `changed=${decision.changed}\nprerelease=${decision.prerelease}\n`
    );
    return 0;
  }
  if (command === 'prerelease' && args.length === 1) {
    process.stdout.write(`prerelease=${isPrerelease(args[0])}\n`);
    return 0;
  }
  if (command === 'ref' && args.length === 2) {
    assertReleaseRef(args[0], args[1]);
    return 0;
  }
  if (command === 'plan' && args.length === 4) {
    const plan = planRelease({
      tag: args[0],
      tagRefs: args[1],
      releases: JSON.parse(args[2]),
      publishRuns: JSON.parse(args[3]),
    });
    console.error(plan.reasons.join('\n'));
    process.stdout.write(
      `create_tag=${plan.createTag}\n` +
        `create_release=${plan.createRelease}\n` +
        `dispatch_publish=${plan.dispatchPublish}\n`
    );
    return 0;
  }
  console.error(
    'usage: release-check.js compare <previous> <current> | prerelease <version>' +
      ' | ref <github.ref> <version>' +
      ' | plan <tag> <tag-refs> <releases> <publish-runs>'
  );
  return 2;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`release-check: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  compareSemver,
  isPrerelease,
  assertReleaseRef,
  decideRelease,
  planRelease,
  pluginVersion,
};

#!/usr/bin/env node
/**
 * Copy package.json's version into every other version-bearing manifest.
 *
 * Runs from the npm `version` lifecycle script (`npm version <patch|minor>
 * --no-git-tag-version`), so a release bump updates them all at once:
 *   - server.json (MCP Registry): top-level and packages[0] version
 *   - plugins/outlook-assistant/.claude-plugin/plugin.json (Claude Code):
 *     version and the pinned npx launcher
 *   - plugins/outlook-assistant/plugin.json + mcp.json (Agent Plugins:
 *     Copilot, VS Code, Cursor): version and the pinned npx launcher
 *   - plugins/outlook-assistant/.cursor-plugin/plugin.json (Cursor): version
 *   - the plugin skill's SKILL.md: frontmatter `metadata.version`
 *   - plugins/outlook-assistant-guard/plugin.yaml (Hermes Agent guard): version
 *
 * Plugin directories reject unpinned launchers, so the npx argument must
 * always name an exact version.
 *
 * At a prerelease (e.g. 3.15.0-rc.1) only server.json moves. The plugin files
 * stay on the last stable version, because the marketplaces serve them from
 * main (#456); the next stable bump moves them again.
 *
 * Usage: node scripts/sync-version.js [--check]
 *   --check  exit 1 if any file is out of sync, without writing
 */
const fs = require('fs');
const path = require('path');
const { pluginVersion } = require('./release-check');

const root = path.join(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));
const version = pkg.version;
const check = process.argv.includes('--check');

const PLUGIN = 'plugins/outlook-assistant';
const CLAUDE_PLUGIN = `${PLUGIN}/.claude-plugin/plugin.json`;
const AGENT_PLUGIN = `${PLUGIN}/plugin.json`;
const CURSOR_PLUGIN = `${PLUGIN}/.cursor-plugin/plugin.json`;
const AGENT_MCP = `${PLUGIN}/mcp.json`;
/** Text files whose version lives in one line of YAML. */
const SKILL_MD = `${PLUGIN}/skills/using-outlook-assistant/SKILL.md`;
const SKILL_VERSION = /^( {2}version: )(['"])([^'"]*)\2$/m;
/** The Hermes Agent guard plugin (#310), a folder of its own. */
const GUARD_YAML = 'plugins/outlook-assistant-guard/plugin.yaml';
const GUARD_VERSION = /^(version: )(['"])([^'"]*)\2$/m;

const isLauncher = (arg) => arg === pkg.name || arg.startsWith(`${pkg.name}@`);

/** The version in every place the plugin carries one. */
function heldPluginVersions() {
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  const held = {};
  for (const file of [CLAUDE_PLUGIN, AGENT_PLUGIN, CURSOR_PLUGIN]) {
    held[file] = JSON.parse(read(file)).version;
  }
  for (const file of [CLAUDE_PLUGIN, AGENT_MCP]) {
    for (const [name, server] of Object.entries(
      JSON.parse(read(file)).mcpServers
    )) {
      held[`${file} (${name} launcher)`] = server.args
        .find(isLauncher)
        ?.slice(pkg.name.length + 1);
    }
  }
  held[SKILL_MD] = SKILL_VERSION.exec(read(SKILL_MD))?.[3];
  held[GUARD_YAML] = GUARD_VERSION.exec(read(GUARD_YAML))?.[3];
  return held;
}

let forPlugin;
try {
  forPlugin = pluginVersion(version, heldPluginVersions());
} catch (error) {
  console.error(`sync-version: ${error.message}`);
  process.exit(1);
}

function pinLaunchers(servers) {
  const pinned = `${pkg.name}@${forPlugin}`;
  for (const server of Object.values(servers)) {
    server.args = server.args.map((arg) => (isLauncher(arg) ? pinned : arg));
  }
}

const updates = {
  'server.json': (json) => {
    json.version = version;
    json.packages[0].version = version;
  },
  [CLAUDE_PLUGIN]: (json) => {
    json.version = forPlugin;
    pinLaunchers(json.mcpServers);
  },
  [AGENT_PLUGIN]: (json) => {
    json.version = forPlugin;
  },
  [CURSOR_PLUGIN]: (json) => {
    json.version = forPlugin;
  },
  [AGENT_MCP]: (json) => {
    pinLaunchers(json.mcpServers);
  },
};

const textUpdates = {
  [SKILL_MD]: (text) =>
    text.replace(
      SKILL_VERSION,
      (_match, key, quote) => `${key}${quote}${forPlugin}${quote}`
    ),
  [GUARD_YAML]: (text) =>
    text.replace(
      GUARD_VERSION,
      (_match, key, quote) => `${key}${quote}${forPlugin}${quote}`
    ),
};

async function main() {
  const prettier = await import('prettier');
  const stale = [];
  for (const [file, update] of Object.entries(textUpdates)) {
    const filePath = path.join(root, file);
    const before = fs.readFileSync(filePath, 'utf8');
    const after = update(before);
    if (after === before) continue;
    stale.push(file);
    if (!check) fs.writeFileSync(filePath, after);
  }
  for (const [file, update] of Object.entries(updates)) {
    const filePath = path.join(root, file);
    const before = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const json = structuredClone(before);
    update(json);
    // Compare content, not text: lint-staged reformats these with Prettier.
    if (JSON.stringify(json) === JSON.stringify(before)) continue;
    stale.push(file);
    if (check) continue;
    const options = await prettier.resolveConfig(filePath);
    fs.writeFileSync(
      filePath,
      await prettier.format(JSON.stringify(json, null, 2), {
        ...options,
        filepath: filePath,
      })
    );
  }

  if (check && stale.length) {
    console.error(
      `Out of sync with package.json ${version}: ${stale.join(', ')}`
    );
    console.error('Run: node scripts/sync-version.js');
    process.exit(1);
  }
  if (!check) {
    console.log(
      stale.length
        ? `Synced ${version}: ${stale.join(', ')}`
        : `All manifests already at ${version}`
    );
    if (forPlugin !== version) {
      console.log(`Plugin files stay on the last stable version ${forPlugin}`);
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

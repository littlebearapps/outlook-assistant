/**
 * Plugin manifest tests.
 *
 * The plugin folder (`plugins/outlook-assistant/`) is what the Claude, GitHub
 * Copilot and Cursor plugin marketplaces install. Those directories reject an
 * unpinned npx launcher, so every manifest must name an exact version: the one
 * in package.json, or the last stable one while package.json is at a prerelease
 * (#456). `npm version` keeps them in step via scripts/sync-version.js, and this
 * suite catches a hand edit that drifts. The Hermes Agent guard
 * (`plugins/outlook-assistant-guard/`) is a separate plugin with its own
 * `plugin.yaml`.
 */
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { isPrerelease } = require('../scripts/release-check');

const execFileAsync = promisify(execFile);

const ROOT = path.join(__dirname, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'outlook-assistant');
const pkg = require('../package.json');
const claudePlugin = require(
  path.join(PLUGIN, '.claude-plugin', 'plugin.json')
);
const agentPlugin = require(path.join(PLUGIN, 'plugin.json'));
const agentMcp = require(path.join(PLUGIN, 'mcp.json'));
const cursorPlugin = require(
  path.join(PLUGIN, '.cursor-plugin', 'plugin.json')
);

const guardYaml = fs.readFileSync(
  path.join(ROOT, 'plugins', 'outlook-assistant-guard', 'plugin.yaml'),
  'utf8'
);
/** A top-level `key: value` line of the guard's plugin.yaml, quotes removed. */
const guardField = (key) =>
  new RegExp(`^${key}: (.*)$`, 'm')
    .exec(guardYaml)?.[1]
    .replace(/^(['"])(.*)\1$/, '$2');

// At a prerelease the --check test below proves the value is stable, older
// than package.json's and the same in every file.
const PLUGIN_VERSION = isPrerelease(pkg.version)
  ? claudePlugin.version
  : pkg.version;
const PINNED = `${pkg.name}@${PLUGIN_VERSION}`;

describe('plugin manifests', () => {
  test('sync-version --check reports every manifest in sync', async () => {
    await expect(
      execFileAsync(process.execPath, [
        path.join(ROOT, 'scripts', 'sync-version.js'),
        '--check',
      ])
    ).resolves.toBeDefined();
  }, 60_000);

  test('versions match package.json, or its last stable version', () => {
    expect(claudePlugin.version).toBe(PLUGIN_VERSION);
    expect(agentPlugin.version).toBe(PLUGIN_VERSION);
    expect(cursorPlugin.version).toBe(PLUGIN_VERSION);
    expect(guardField('version')).toBe(PLUGIN_VERSION);
  });

  test('the Hermes guard is a native plugin named for the catalog, with a SemVer floor', () => {
    expect(guardField('name')).toBe('outlook-assistant-guard');
    // Hermes's catalog rule 14: a SemVer floor, never a CalVer date.
    expect(guardField('requires_hermes')).toMatch(/^>=\d+\.\d+\.\d+$/);
    // A plugin.json beside plugin.yaml would be ignored (plugin.yaml wins).
    expect(
      fs.existsSync(
        path.join(ROOT, 'plugins', 'outlook-assistant-guard', 'plugin.json')
      )
    ).toBe(false);
  });

  test('every npx launcher is pinned to that exact version', () => {
    for (const servers of [claudePlugin.mcpServers, agentMcp.mcpServers]) {
      for (const server of Object.values(servers)) {
        expect(server.command).toBe('npx');
        expect(server.args).toContain(PINNED);
      }
    }
  });

  test('Agent Plugins files use the 1.0.0 schemas and stdio transport', () => {
    expect(agentPlugin.$schema).toBe(
      'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
    );
    expect(agentMcp.$schema).toBe(
      'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json'
    );
    expect(agentMcp.mcpServers.outlook.type).toBe('stdio');
  });

  test('no manifest carries a client secret', () => {
    const text = JSON.stringify([
      claudePlugin,
      agentPlugin,
      agentMcp,
      cursorPlugin,
    ]);
    expect(text).not.toMatch(/CLIENT_SECRET/);
  });

  test('every Claude userConfig value has a default, so Cowork can load it', () => {
    for (const option of Object.values(claudePlugin.userConfig)) {
      expect(option).toHaveProperty('default');
      expect(option.sensitive).toBeUndefined();
    }
  });

  test('the Cursor manifest declares no MCP servers, so Cursor uses mcp.json', () => {
    // Without .cursor-plugin, Cursor loads .claude-plugin's inline servers
    // and passes ${user_config.*} through unexpanded (Cursor CLI 2026.10.01).
    expect(cursorPlugin.mcpServers).toBeUndefined();
    expect(JSON.stringify(agentMcp)).not.toMatch(/\$\{user_config\./);
  });
});

// Runs the real script on a copy of the versioned files, bumping package.json
// as `npm version` does before its `version` script.
describe('scripts/sync-version.js', () => {
  const FILES = [
    '.claude-plugin/plugin.json',
    '.cursor-plugin/plugin.json',
    'plugin.json',
    'mcp.json',
    'skills/using-outlook-assistant/SKILL.md',
  ];
  /** The Hermes guard, a plugin folder of its own (path as edit() takes it). */
  const GUARD = '../outlook-assistant-guard/plugin.yaml';
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-version-'));
    for (const file of [
      'package.json',
      'server.json',
      '.prettierrc',
      'scripts/sync-version.js',
      'scripts/release-check.js',
      ...[...FILES, GUARD].map((f) => `plugins/outlook-assistant/${f}`),
    ]) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.copyFileSync(path.join(ROOT, file), path.join(dir, file));
    }
    fs.symlinkSync(
      path.join(ROOT, 'node_modules'),
      path.join(dir, 'node_modules')
    );
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const read = (file) => fs.readFileSync(path.join(dir, file), 'utf8');
  const readPlugin = (file) => read(`plugins/outlook-assistant/${file}`);
  const edit = (file, from, to) => {
    const text = readPlugin(file);
    expect(text).toContain(from);
    fs.writeFileSync(
      path.join(dir, 'plugins/outlook-assistant', file),
      text.replace(from, to)
    );
  };
  const sync = (...args) =>
    execFileAsync(process.execPath, [
      path.join(dir, 'scripts', 'sync-version.js'),
      ...args,
    ]);
  const bump = (version) => {
    const json = JSON.parse(read('package.json'));
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({ ...json, version })
    );
    return sync();
  };
  /** Every version a plugin user would get, launcher pins included. */
  const pluginVersions = () => {
    const claude = JSON.parse(readPlugin('.claude-plugin/plugin.json'));
    const mcp = JSON.parse(readPlugin('mcp.json'));
    const pins = [claude, mcp].flatMap((json) =>
      Object.values(json.mcpServers).map((server) =>
        server.args.find((arg) => arg.startsWith(`${pkg.name}@`))
      )
    );
    return [
      claude.version,
      JSON.parse(readPlugin('plugin.json')).version,
      JSON.parse(readPlugin('.cursor-plugin/plugin.json')).version,
      /^ {2}version: '(.+)'$/m.exec(readPlugin(FILES[4]))[1],
      /^version: '(.+)'$/m.exec(readPlugin(GUARD))[1],
      ...pins.map((pin) => pin.slice(pkg.name.length + 1)),
    ];
  };
  const all = (version) => Array(7).fill(version);

  test.each(['patch', 'prepatch'])(
    'npm version %s stages only the release files (#557)',
    async (change) => {
      await bump('8.0.0');
      const options = {
        cwd: dir,
        env: { PATH: process.env.PATH, HOME: dir, npm_config_offline: 'true' },
      };
      const git = async (...args) =>
        (await execFileAsync('git', args, options)).stdout.trim();
      const plugin = 'plugins/outlook-assistant';
      const readme = path.join(dir, plugin, 'README.md');
      fs.writeFileSync(readme, 'Plugin\n');
      await git('init', '-q');
      await git('add', '--', 'server.json', 'plugins');
      const before = await git('write-tree');

      fs.appendFileSync(readme, 'Unfinished edit\n');
      fs.writeFileSync(path.join(dir, plugin, 'local-notes.txt'), 'Notes\n');
      const expected = ['server.json'];
      if (change === 'patch') {
        // A manifest already at the new version still belongs in the bump.
        edit('plugin.json', '8.0.0', '8.0.1');
        for (const file of [...FILES, GUARD]) {
          expected.push(path.posix.join(plugin, file));
        }
      } else {
        // A prerelease leaves even the plugin manifests alone (#456).
        fs.appendFileSync(path.join(dir, plugin, 'plugin.json'), '\n');
      }

      await execFileAsync(
        'npm',
        ['version', change, '--no-git-tag-version'],
        options
      );
      const staged = await git('diff', '--cached', '--name-only', before);
      expect(staged.split('\n')).toEqual(expected.sort());
      await sync('--check');
    },
    120_000
  );

  test('stable → rc.1 → rc.2 → stable: the plugin skips the prereleases', async () => {
    await bump('8.0.0');
    expect(pluginVersions()).toEqual(all('8.0.0'));

    for (const rc of ['8.1.0-rc.1', '8.1.0-rc.2']) {
      await bump(rc);
      expect(pluginVersions()).toEqual(all('8.0.0'));
      expect(JSON.parse(read('server.json'))).toMatchObject({
        version: rc,
        packages: [{ version: rc }],
      });
      await sync('--check');
    }

    await bump('8.1.0');
    expect(pluginVersions()).toEqual(all('8.1.0'));
    await sync('--check');
  }, 120_000);

  test.each([
    ['.claude-plugin/plugin.json', '"version": "8.0.0"', '"version": "7.9.9"'],
    ['.cursor-plugin/plugin.json', '8.0.0', '8.1.0-rc.1'],
    ['mcp.json', '@8.0.0', '@latest'],
    ['mcp.json', '@8.0.0', ''],
    ['skills/using-outlook-assistant/SKILL.md', "'8.0.0'", "'8.1.0'"],
    [GUARD, "'8.0.0'", "'8.1.0'"],
  ])(
    '--check at a prerelease fails when %s drifts (%s → %s)',
    async (file, from, to) => {
      await bump('8.0.0');
      await bump('8.1.0-rc.1');
      edit(file, from, to);
      await expect(sync('--check')).rejects.toMatchObject({
        code: 1,
        stderr: expect.stringContaining(file.replaceAll('../', '')),
      });
    },
    120_000
  );

  test('--check after a stable bump still fails on a plugin left behind', async () => {
    await bump('8.1.0');
    edit('mcp.json', '@8.1.0', '@8.0.0');
    await expect(sync('--check')).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('mcp.json'),
    });
  }, 120_000);

  // With no version line there is nothing to compare, which used to look the
  // same as "in sync" (#324).
  test.each([
    ['is missing', "  version: '8.1.0'\n", ''],
    ['is not quoted', "'8.1.0'", '8.1.0'],
    [
      'is there twice',
      "  version: '8.1.0'\n",
      "  version: '8.1.0'\n  version: '8.0.0'\n",
    ],
  ])(
    'fails, with or without --check, when the SKILL.md version %s',
    async (_name, from, to) => {
      await bump('8.1.0');
      edit(FILES[4], from, to);
      for (const args of [['--check'], []]) {
        await expect(sync(...args)).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringMatching(/SKILL\.md.*metadata\.version/),
        });
      }
    },
    120_000
  );

  test.each([
    ['is missing', "version: '8.1.0'\n", ''],
    ['is not quoted', "version: '8.1.0'", 'version: 8.1.0'],
    [
      'is there twice',
      "version: '8.1.0'\n",
      "version: '8.1.0'\nversion: '8.0.0'\n",
    ],
  ])(
    'fails, with or without --check, when the Hermes guard version %s',
    async (_name, from, to) => {
      await bump('8.1.0');
      const file = path.join(
        dir,
        'plugins/outlook-assistant-guard/plugin.yaml'
      );
      const before = fs.readFileSync(file, 'utf8');
      expect(before).toContain(from);
      fs.writeFileSync(file, before.replace(from, to));
      for (const args of [['--check'], []]) {
        await expect(sync(...args)).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringMatching(/outlook-assistant-guard.*version/),
        });
      }
    },
    120_000
  );

  test('a version line in the SKILL.md body does not count', async () => {
    await bump('8.1.0');
    edit(FILES[4], "  version: '8.1.0'\n", '');
    fs.appendFileSync(
      path.join(dir, 'plugins/outlook-assistant', FILES[4]),
      "\n  version: '8.1.0'\n"
    );
    await expect(sync('--check')).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/SKILL\.md.*metadata\.version/),
    });
  }, 120_000);

  test.each(['.claude-plugin/plugin.json', 'mcp.json'])(
    'fails, with or without --check, when %s has no npx launcher',
    async (file) => {
      await bump('8.1.0');
      const absent = [
        (json) => {
          const [server] = Object.values(json.mcpServers);
          server.args = server.args.filter((arg) => !arg.startsWith(pkg.name));
        },
        (json) => {
          json.mcpServers = {};
        },
      ];
      const original = readPlugin(file);
      for (const remove of absent) {
        const json = JSON.parse(original);
        remove(json);
        fs.writeFileSync(
          path.join(dir, 'plugins/outlook-assistant', file),
          JSON.stringify(json)
        );
        for (const args of [['--check'], []]) {
          await expect(sync(...args)).rejects.toMatchObject({
            code: 1,
            stderr: expect.stringContaining(`${file} has no`),
          });
        }
      }
    },
    120_000
  );
});

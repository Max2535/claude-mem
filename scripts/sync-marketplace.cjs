#!/usr/bin/env node

const { execSync } = require('child_process');
const { existsSync, readFileSync } = require('fs');
const path = require('path');
const os = require('os');
const { mirrorDirectory } = require('./mirror-dir.cjs');

/**
 * This fork's identity, read from the marketplace manifest rather than spelled
 * out again. `src/shared/plugin-identity.ts` is the source for the TypeScript
 * side, but a .cjs build script cannot import it — and a hand-copied literal
 * here is the exact drift 3ba70fdb..9ce48986 spent three commits removing.
 * `.claude-plugin/marketplace.json` is ground truth: it is the file Claude Code
 * itself reads, and the build now asserts it against PLUGIN_NAME/MARKETPLACE_NAME.
 */
function readIdentity() {
  const manifest = JSON.parse(
    readFileSync(path.join(__dirname, '..', '.claude-plugin', 'marketplace.json'), 'utf-8')
  );
  const marketplace = manifest.name;
  const plugin = manifest.plugins[0].name;
  if (!marketplace || !plugin) {
    throw new Error('.claude-plugin/marketplace.json is missing a marketplace or plugin name');
  }
  return { marketplace, plugin };
}

const { marketplace: MARKETPLACE_NAME, plugin: PLUGIN_NAME } = readIdentity();
const INSTALLED_PATH = path.join(os.homedir(), '.claude', 'plugins', 'marketplaces', MARKETPLACE_NAME);
const CACHE_BASE_PATH = path.join(os.homedir(), '.claude', 'plugins', 'cache', MARKETPLACE_NAME, PLUGIN_NAME);

const BASE_EXCLUDES = [
  '.git',
  'bun.lock',
  'package-lock.json',
  'scripts/package.json',
  'scripts/node_modules',
  '/workers',
];

function getCurrentBranch() {
  try {
    if (!existsSync(path.join(INSTALLED_PATH, '.git'))) {
      return null;
    }
    return execSync('git rev-parse --abbrev-ref HEAD', {
      cwd: INSTALLED_PATH,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe']
    }).trim();
  } catch {
    return null;
  }
}

function getGitignoreExcludes(basePath) {
  const gitignorePath = path.join(basePath, '.gitignore');
  if (!existsSync(gitignorePath)) return [];

  // plugin/.mcp.json is tracked and must ship: a directory-source marketplace
  // is read in place by Claude Code, so excluding it leaves mcp-search
  // unregistered. The root .gitignore entry only targets a developer's own
  // project-level .mcp.json.
  const syncManagedFiles = new Set(['.mcp.json']);

  const lines = readFileSync(gitignorePath, 'utf-8').split('\n');
  return lines
    .map(line => line.trim())
    .filter(line =>
      line &&
      !line.startsWith('#') &&
      !line.startsWith('!') &&
      !syncManagedFiles.has(line)
    );
}

function getMarketplaceExcludes(rootDir) {
  return [...BASE_EXCLUDES, ...getGitignoreExcludes(rootDir)];
}

function getPluginVersion() {
  try {
    const pluginJsonPath = path.join(__dirname, '..', 'plugin', '.claude-plugin', 'plugin.json');
    const pluginJson = JSON.parse(readFileSync(pluginJsonPath, 'utf-8'));
    return pluginJson.version;
  } catch (error) {
    console.error('\x1b[31m%s\x1b[0m', 'Failed to read plugin version:', error.message);
    process.exit(1);
  }
}

function main() {
  const branch = getCurrentBranch();
  const isForce = process.argv.includes('--force');

  if (branch && branch !== 'main' && !isForce) {
    console.log('');
    console.log('\x1b[33m%s\x1b[0m', `WARNING: Installed plugin is on beta branch: ${branch}`);
    console.log('\x1b[33m%s\x1b[0m', 'Running sync would overwrite beta code.');
    console.log('');
    console.log('Options:');
    console.log('  1. Use the claude-mem UI on the configured worker port to update beta');
    console.log('  2. Switch to stable in UI first, then run sync');
    console.log('  3. Force sync: npm run sync-marketplace:force');
    console.log('');
    process.exit(1);
  }

  console.log('Syncing to marketplace...');
  try {
    const rootDir = path.join(__dirname, '..');

    const marketplace = mirrorDirectory(rootDir, INSTALLED_PATH, {
      exclude: getMarketplaceExcludes(rootDir)
    });
    console.log(`Marketplace: ${marketplace.copied} copied, ${marketplace.metadata} metadata reconciled, ${marketplace.deleted} stale removed`);

    console.log('Running bun install in marketplace...');
    execSync('bun install', { cwd: INSTALLED_PATH, stdio: 'inherit' });

    const version = getPluginVersion();
    const CACHE_VERSION_PATH = path.join(CACHE_BASE_PATH, version);

    const pluginDir = path.join(rootDir, 'plugin');

    console.log(`Syncing to cache folder (version ${version})...`);
    const cache = mirrorDirectory(pluginDir, CACHE_VERSION_PATH, {
      exclude: ['.git', ...getGitignoreExcludes(pluginDir)]
    });
    console.log(`Cache: ${cache.copied} copied, ${cache.metadata} metadata reconciled, ${cache.deleted} stale removed`);

    console.log(`Running bun install in cache folder (version ${version})...`);
    execSync(`bun install`, { cwd: CACHE_VERSION_PATH, stdio: 'inherit' });

    console.log('\x1b[32m%s\x1b[0m', 'Sync complete!');

  } catch (error) {
    console.error('\x1b[31m%s\x1b[0m', 'Sync failed:', error.message);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { getGitignoreExcludes, getMarketplaceExcludes, INSTALLED_PATH, CACHE_BASE_PATH };

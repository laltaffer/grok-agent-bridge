// Config and the project gate. A Grok bot can only name a project alias that the user
// added with `agent-bridge allow`; it never passes a path. Sealed projects never pass.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { STATE_DIR, readJson, writeJson, ensureDirs } from './state.mjs';

export const CONFIG_FILE = path.join(STATE_DIR, 'config.json');

const DEFAULTS = {
  bins: { claude: null, codex: null },
  models: { claude: null, codex: null },
  limits: { maxRunning: 3, timeoutMinutes: 15, maxOutputChars: 60000 },
  // With requireTier, a folder without a `privacy:` line counts as sealed.
  requireTier: true,
  projects: {},
  bots: {},
};

export function loadConfig() {
  const c = readJson(CONFIG_FILE, {});
  return {
    bins: { ...DEFAULTS.bins, ...c.bins },
    models: { ...DEFAULTS.models, ...c.models },
    limits: { ...DEFAULTS.limits, ...c.limits },
    requireTier: c.requireTier !== false,
    projects: { ...c.projects },
    bots: { ...c.bots },
  };
}

export function saveConfig(config) {
  ensureDirs();
  writeJson(CONFIG_FILE, config);
}

export const expandHome = (p) => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

// Read `privacy:` and `private_paths:` from the nearest _brain.md at or above dir.
// A `.sealed` file seals its folder and everything below it, whatever _brain.md says.
export function readPrivacy(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.sealed'))) return { tier: 'sealed', brainDir: d, privatePaths: [] };
    if (d === path.dirname(d)) break;
  }
  for (let d = dir; ; d = path.dirname(d)) {
    const brain = path.join(d, '_brain.md');
    if (fs.existsSync(brain)) {
      const text = fs.readFileSync(brain, 'utf8');
      const fm = text.startsWith('---') ? text.split(/^---\s*$/m)[1] ?? '' : '';
      // Exact values only: "privacy: public-ish" is not public.
      const tier = fm.match(/^privacy:\s*(public|private|sealed)\s*(?:#.*)?$/m)?.[1] ?? null;
      const privatePaths = (fm.match(/^private_paths:\s*(.+)$/m)?.[1] ?? '')
        .split(',').map((s) => s.replace(/[[\]"'`]/g, '').trim().replace(/\/$/, ''))
        .filter((s) => s && !s.startsWith('/') && !s.split('/').includes('..'));
      return { tier, brainDir: d, privatePaths };
    }
    if (d === path.dirname(d)) return { tier: null, brainDir: null, privatePaths: [] };
  }
}

// Effective tier for a directory. A missing tier counts as sealed unless config turns
// requireTier off (then the allowlist alone decides); an unknown tier is always sealed.
export function effectiveTier(dir) {
  const { tier, brainDir, privatePaths } = readPrivacy(dir);
  if (tier === 'sealed' && brainDir) {
    const rel = path.relative(brainDir, dir);
    if (privatePaths.some((p) => rel === p || rel.startsWith(p + path.sep))) return 'private';
  }
  if (!tier && !brainDir && !loadConfig().requireTier) return 'private';
  return tier ?? 'sealed';
}

// A private project can hold a sealed one (a nested repo with its own _brain.md).
// The agent would see the whole tree, so any sealed descendant blocks the project.
// Fails closed: an unreadable folder or a tree too large to scan counts as sealed.
const SCAN_BUDGET = 20000;

// A clean scan is remembered with every folder's ctime. Adding, removing, renaming or
// chmod-ing an entry changes its folder's ctime, so comparing them proves the tree still
// has the same folders without listing it again; tier files are read again every time.
const scans = new Map(); // root -> { dirs: [[dir, ctime]], tiered: [dir] }

function unchanged({ dirs, tiered }) {
  try {
    return dirs.every(([d, ctime]) => fs.lstatSync(d).ctimeMs === ctime)
      && tiered.every((d) => effectiveTier(d) !== 'sealed');
  } catch {
    return false;
  }
}

export function sealedDescendant(root) {
  const known = scans.get(root);
  if (known && unchanged(known)) return null;
  scans.delete(root);
  const started = Date.now();
  const scan = { dirs: [], tiered: [] };
  let settled = true;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    if (scan.dirs.length >= SCAN_BUDGET) return dir;
    let entries;
    try {
      const { ctimeMs } = fs.lstatSync(dir); // before listing, so a later change shows
      if (ctimeMs > started - 1000) settled = false; // too fresh to tell apart from a change
      scan.dirs.push([dir, ctimeMs]);
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch { return dir; }
    let tiered = false;
    for (const e of entries) {
      if (e.isDirectory()) {
        if (e.name !== '.git' && e.name !== 'node_modules') stack.push(path.join(dir, e.name));
      } else if (/^(_brain\.md|\.sealed)$/i.test(e.name)) tiered = true;
    }
    if (tiered && dir !== root) {
      if (effectiveTier(dir) === 'sealed') return dir;
      scan.tiered.push(dir);
    }
  }
  if (settled) scans.set(root, scan);
  return null;
}

export function resolveProject(config, alias) {
  const entry = config.projects[alias];
  if (!entry) throw new Error(`Unknown project "${alias}". Call list_targets for the allowed names.`);
  let real;
  try {
    real = fs.realpathSync(expandHome(entry.path));
  } catch {
    throw new Error(`Project "${alias}" path no longer exists.`);
  }
  if (!fs.statSync(real).isDirectory()) throw new Error(`Project "${alias}" is not a directory.`);
  const tier = effectiveTier(real);
  if (tier === 'sealed') throw new Error(`Project "${alias}" is sealed (or has no privacy tier) and cannot be shared with Grok.`);
  if (sealedDescendant(real)) throw new Error(`Project "${alias}" contains a sealed project, or a folder the bridge cannot check, and cannot be shared with Grok.`);
  return { alias, path: real, write: entry.write === true, tier };
}

// Names only, so this reads each project's own tier and skips the nested scan:
// resolveProject runs the full check before anything in a project is read.
export function listProjects(config) {
  return Object.entries(config.projects).flatMap(([alias, entry]) => {
    try {
      const sealed = effectiveTier(fs.realpathSync(expandHome(entry.path))) === 'sealed';
      return sealed ? [] : [{ project: alias, write_allowed: entry.write === true }];
    } catch {
      return [];
    }
  });
}

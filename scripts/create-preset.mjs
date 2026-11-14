#!/usr/bin/env node
/**
 * Create (or remove) an agent preset that uses dsh-hypercompact.
 *
 *   node scripts/create-preset.mjs [--from standard] [--id hypercompact] [--profile web]
 *                                  [--force] [--print] [--no-install] [--remove]
 *
 * The preset is a copy of a SHIPPED preset (default `standard`) from the
 * installed dsh, with two changes: the `compaction-basic` row is replaced by
 * `dsh-hypercompact`, and (dsh 0.2+) the preset mounts the shipped code-mode
 * executor (`tool-executor-ptc`, the `run_code` tool) exactly like dsh's own
 * `ptc` preset — pass `--no-ptc` to keep plain native tool calls. Shipped
 * files are only read, never written. The script detects which preset model
 * the installed dsh uses:
 *
 * - dsh 0.1.5 (directory presets): writes `$DSH_HOME/.agent-presets/<id>/`
 *   (agent.cordis.yml + preset.yml), visible to every profile.
 * - dsh 0.1.7 and 0.2 (preset declarations): writes a small local bundle to
 *   `$DSH_HOME/hypercompact/preset-<id>/` whose cordis.patch.yml declares an
 *   `@deepseek-ai/dsh-agent-preset` row, then installs it into the profile
 *   with `dsh plugin --profile <profile> add` (the documented way to add a
 *   preset). `--no-install` only writes the bundle and prints the command.
 *
 * `--print` writes nothing and prints what would be written. `--remove` deletes
 * what this script created (run it BEFORE uninstalling dsh-hypercompact: a
 * preset naming a missing package cannot mount). After upgrading dsh, run the
 * script again with `--force` so the copy follows the new shipped preset.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, cpSync, rmSync, rmdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { findDsh } from './find-dsh.mjs';
import { cleanProfilePatch } from './profile-patch.mjs';

const args = process.argv.slice(2);
const option = (key, fallback) => {
  const index = args.indexOf(`--${key}`);
  return index === -1 ? fallback : args[index + 1];
};
const from = option('from', 'standard');
const id = option('id', 'hypercompact');
const profile = option('profile', 'web');
const force = args.includes('--force');
const printOnly = args.includes('--print');
const remove = args.includes('--remove');
const noInstall = args.includes('--no-install');
const ptcEnabled = !args.includes('--no-ptc');

function fail(message, code = 1) {
  console.error(`create-preset: ${message}`);
  process.exit(code);
}

if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) fail(`invalid preset id "${id}" (use lowercase letters, digits, and hyphens)`, 2);
if (!/^[A-Za-z0-9._-]+$/.test(profile)) fail(`invalid profile name "${profile}"`, 2);

const home = resolve(process.env.DSH_HOME ?? join(homedir(), '.dsh'));
const entry = findDsh();
if (entry === undefined) fail('cannot find the dsh CLI; install @deepseek-ai/dsh or set DSH_ENTRY to its lib/bin.js');
const require = createRequire(entry);
const MARKER = 'create-preset.mjs';

function packageDir(name) {
  try {
    return dirname(require.resolve(`${name}/package.json`));
  } catch {
    return undefined;
  }
}

const executorPackage = packageDir('@deepseek-ai/dsh-tool-executor-ptc');

/**
 * The tool-executor rows the installed dsh's own `ptc` preset mounts,
 * verbatim. That preset is the shipped source of truth for code mode, so the
 * copy follows whatever the running dsh expects (row shape and config).
 * @returns {string[] | null} row blocks, or null when this dsh has no code mode.
 */
function shippedExecutorRows() {
  const ptcPatch = webApp === undefined ? undefined : join(webApp, 'presets', 'ptc.patch.yml');
  if (ptcPatch === undefined || !existsSync(ptcPatch) || executorPackage === undefined) return null;
  const lines = readFileSync(ptcPatch, 'utf8').split('\n');
  const rows = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = /^(\s*)- id: (tool-executor-[a-z0-9-]+)\s*$/.exec(lines[index]);
    if (match === null) continue;
    const indent = match[1];
    let end = index + 1;
    while (end < lines.length && (lines[end].startsWith(`${indent}  `) || lines[end].trim() === '')) end += 1;
    rows.push({ indent, text: lines.slice(index, end) });
    index = end - 1;
  }
  return rows.length > 0 ? rows : null;
}

/**
 * Append the shipped code-mode executor rows to a preset declaration's
 * plugins list (no-op on dsh releases without the executor package, when
 * --no-ptc is set, or when the copied preset already mounts an executor).
 */
function addCodeMode(declaration) {
  if (!ptcEnabled || executorPackage === undefined) return { text: declaration, note: null };
  if (/^\s*- id: tool-executor-/m.test(declaration)) return { text: declaration, note: 'already mounts a tool executor' };
  const rows = shippedExecutorRows();
  if (rows === null) return { text: declaration, note: null };
  const lines = declaration.split('\n');
  const pluginsAt = lines.findIndex((line) => /^(\s*)plugins:\s*$/.test(line));
  const afterPlugins = pluginsAt === -1 ? undefined : lines[pluginsAt + 1];
  if (afterPlugins === undefined) return { text: declaration, note: null };
  const childIndent = /^(\s*)/.exec(afterPlugins)[1];
  const block = rows
    .map(({ indent, text }) => text.map((line) => (line.startsWith(indent) ? childIndent + line.slice(indent.length) : line)).join('\n'))
    .join('\n');
  let last = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].startsWith(`${childIndent}- id: `)) last = index;
  }
  if (last === -1) return { text: declaration, note: null };
  let end = last + 1;
  while (end < lines.length && (lines[end].startsWith(`${childIndent}  `) || lines[end].trim() === '')) end += 1;
  lines.splice(end, 0, block);
  return { text: lines.join('\n'), note: `code mode: ${rows.map((row) => /^- id: (.+)$/.exec(row.text[0].trim())[1]).join(', ')}` };
}

/** Run the installed dsh CLI (the one this script resolved, not whatever `dsh` is first on PATH). */
function dsh(commandArgs) {
  console.log(`> dsh ${commandArgs.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')}`);
  const result = spawnSync(process.execPath, [entry, ...commandArgs], { stdio: 'inherit', env: process.env });
  return result.status === 0;
}

/** The compaction row that replaces compaction-basic, at a given indentation. */
function hypercompactRow(indent) {
  return [
    `- id: hypercompact`,
    `  name: dsh-hypercompact`,
    `  # All keys are optional; these are the defaults. See the dsh-hypercompact README.`,
    `  config:`,
    `    maxRequestBytes: 5000000     # compact when the next request body would exceed this`,
    `    targetRequestBytes: 1500000  # ...and compact down to about this`,
    `    retainTurns: 2               # newest complete turns kept verbatim`,
    `    retainBytes: 400000          # newest request bytes kept verbatim`,
    `    keepRecentImages: 2          # newest inline images kept; older ones become labels`,
    `    dryRun: false`,
  ].map((line) => indent + line).join('\n');
}

/** Replace the compaction-basic row (at any indentation) with the hypercompact row. */
function swapCompactionRow(text, where) {
  const basicRow = /^( *)- id: compaction-basic\n\1  name: '@deepseek-ai\/dsh-compaction-basic'\n(?:\1  [^\n]*\n|\1    [^\n]*\n)*/m;
  if (!basicRow.test(text)) fail(`could not find the compaction-basic row in ${where}; edit the preset by hand (see README)`);
  return text.replace(basicRow, (_match, indent) => `${hypercompactRow(indent)}\n`);
}

/** Delete a directory tree, then its parent if that is now empty. */
function removeTree(dir) {
  rmSync(dir, { recursive: true, force: true });
  try {
    if (readdirSync(dirname(dir)).length === 0) rmdirSync(dirname(dir));
  } catch {
    /* parent missing or not empty: leave it */
  }
}

/** A 0.1.5 preset directory this script created. */
const legacyDir = join(home, '.agent-presets', id);
const legacyExists = existsSync(join(legacyDir, 'agent.cordis.yml')) && readFileSync(join(legacyDir, 'agent.cordis.yml'), 'utf8').includes(MARKER);

const presetsPackage = packageDir('@deepseek-ai/dsh-agent-presets');
const webApp = packageDir('@deepseek-ai/dsh-web-app');
const directoryModel = presetsPackage !== undefined && existsSync(join(presetsPackage, 'presets', from, 'agent.cordis.yml'));
const declarationModel = !directoryModel && webApp !== undefined && existsSync(join(webApp, 'presets', `${from}.patch.yml`));
if (!directoryModel && !declarationModel) fail(`shipped preset "${from}" not found in this dsh install (${entry})`);

if (directoryModel) {
  // ── dsh 0.1.5: directory presets ────────────────────────────────────────
  const source = join(presetsPackage, 'presets', from);
  if (remove) {
    if (!existsSync(legacyDir)) fail(`no preset at ${legacyDir}`);
    if (!legacyExists) fail(`${legacyDir} was not created by this script; remove it by hand`);
    if (printOnly) {
      console.log(`would delete ${legacyDir}`);
      process.exit(0);
    }
    removeTree(legacyDir);
    console.log(`removed preset "${id}" (${legacyDir})`);
    process.exit(0);
  }
  const composition = `# Local copy of the shipped "${from}" preset with dsh-hypercompact as the
# compaction engine. Generated by dsh-hypercompact/scripts/${MARKER}.
# Only the compaction-basic row below was changed.

${swapCompactionRow(readFileSync(join(source, 'agent.cordis.yml'), 'utf8'), `${from}/agent.cordis.yml`)}`;
  if (printOnly) {
    process.stdout.write(composition);
    process.exit(0);
  }
  if (existsSync(legacyDir) && !force) fail(`${legacyDir} already exists; pass --force to overwrite it`);
  mkdirSync(legacyDir, { recursive: true });
  // Carry any preset-local assets (skills, etc.) along with the composition.
  for (const item of readdirSync(source, { withFileTypes: true })) {
    if (item.name === 'agent.cordis.yml' || item.name === 'preset.yml') continue;
    cpSync(join(source, item.name), join(legacyDir, item.name), { recursive: true });
  }
  writeFileSync(join(legacyDir, 'agent.cordis.yml'), composition);
  writeFileSync(join(legacyDir, 'preset.yml'), `name: Hypercompact (${from})
description: The shipped "${from}" coding agent with dsh-hypercompact — deterministic, zero-LLM, byte-budget compaction and recall of compacted history.
`);
  console.log(`created preset "${id}" at ${legacyDir}`);
  console.log('Next: restart dsh, start a NEW session, and pick "Hypercompact" in the preset picker before the first message.');
  process.exit(0);
}

// ── dsh 0.1.7 / 0.2: a local bundle declaring the preset ────────────────────
const bundleDir = join(home, 'hypercompact', `preset-${id}`);
const bundleName = id === 'hypercompact' ? 'dsh-hypercompact-preset' : `dsh-hypercompact-preset-${id}`;
const profileDir = join(home, 'profiles', profile);

function installedInProfile() {
  try {
    return JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8')).dependencies?.[bundleName] !== undefined;
  } catch {
    return false;
  }
}

/**
 * Remove stale `preset-<id>` rows from the profile's own patch layer. That
 * layer applies after every bundle, so a leftover `disabled: true` override
 * (or an old inline declaration) hides the preset this script installs.
 * The original file is kept next to it as `cordis.patch.yml.bak-hypercompact`.
 */
function cleanProfile({ dryRun }) {
  const patchFile = join(profileDir, 'cordis.patch.yml');
  if (!existsSync(patchFile)) return;
  const original = readFileSync(patchFile, 'utf8');
  const { text, removed } = cleanProfilePatch(original, id);
  if (removed.length === 0) return;
  if (dryRun) {
    for (const item of removed) console.log(`would remove from ${patchFile}: ${item}`);
    return;
  }
  writeFileSync(`${patchFile}.bak-hypercompact`, original);
  writeFileSync(patchFile, text);
  for (const item of removed) console.log(`removed from ${patchFile}: ${item}`);
  console.log(`(previous file saved as ${patchFile}.bak-hypercompact)`);
}

if (remove) {
  const installed = installedInProfile();
  if (!installed && !existsSync(bundleDir) && !legacyExists) fail(`nothing to remove: no ${bundleName} in profile "${profile}", no ${bundleDir}`);
  if (printOnly) {
    if (installed) console.log(`would run: dsh plugin --profile ${profile} remove ${bundleName}`);
    if (existsSync(bundleDir)) console.log(`would delete ${bundleDir}`);
    if (legacyExists) console.log(`would delete the old 0.1.5 preset folder ${legacyDir}`);
    process.exit(0);
  }
  if (installed && !dsh(['plugin', '--profile', profile, 'remove', bundleName])) fail(`could not remove ${bundleName}; run: dsh plugin --profile ${profile} remove ${bundleName}`);
  cleanProfile({ dryRun: false });
  if (existsSync(bundleDir)) removeTree(bundleDir);
  if (legacyExists) removeTree(legacyDir);
  console.log(`removed preset "${id}" (bundle ${bundleName}) from profile "${profile}"`);
  console.log('Restart dsh to apply.');
  process.exit(0);
}

if (!existsSync(join(profileDir, 'package.json'))) fail(`profile "${profile}" does not exist at ${profileDir}; start it once with: dsh --profile ${profile}`);
if (existsSync(bundleDir) && !force) fail(`${bundleDir} already exists; pass --force to regenerate it (for example after upgrading dsh)`);

const shipped = readFileSync(join(webApp, 'presets', `${from}.patch.yml`), 'utf8');
let declaration = shipped.split('\n').filter((line) => !line.startsWith('#')).join('\n').trim();
if (!/^- insert:\n {4}- id: preset-[a-z0-9-]+\n/.test(declaration)) fail(`unexpected layout in ${from}.patch.yml; edit the preset by hand (see README)`);
declaration = declaration
  .replace(/^( {4}- id: )preset-[a-z0-9-]+$/m, `$1preset-${id}`)
  .replace(/^( {8}id: )[a-z0-9-]+$/m, `$1${id}\n        name: Hypercompact (${from})\n        description: The shipped "${from}" coding agent with dsh-hypercompact (deterministic, zero-LLM, byte-budget compaction).`)
  .replace(/^ {8}order: \d+\n/m, '');
declaration = swapCompactionRow(`${declaration}\n`, `${from}.patch.yml`);
const codeMode = addCodeMode(declaration);
declaration = codeMode.text;
const patch = `# Preset "${id}": a copy of the shipped "${from}" preset with dsh-hypercompact
# as the compaction engine. Generated by dsh-hypercompact/scripts/${MARKER}.
# Changed: the compaction row,${codeMode.note === null ? '' : codeMode.note.startsWith('already') ? ' nothing else' : ` and the ${codeMode.note.replace('code mode: ', '')} row(s) from dsh's ptc preset`}.
# Regenerate with --force after upgrading dsh.
${declaration}`;
const manifest = `${JSON.stringify({
  name: bundleName,
  version: '1.0.0',
  private: true,
  description: `Agent preset "${id}" using dsh-hypercompact (generated by dsh-hypercompact/scripts/${MARKER})`,
  type: 'module',
  dsh: { bundle: { patch: './cordis.patch.yml' } },
}, null, 2)}\n`;

if (printOnly) {
  console.log(`# ${join(bundleDir, 'package.json')}\n${manifest}\n# ${join(bundleDir, 'cordis.patch.yml')}\n${patch}`);
  cleanProfile({ dryRun: true });
  process.exit(0);
}
cleanProfile({ dryRun: false });
mkdirSync(bundleDir, { recursive: true });
writeFileSync(join(bundleDir, 'package.json'), manifest);
writeFileSync(join(bundleDir, 'cordis.patch.yml'), patch);
console.log(`wrote preset bundle ${bundleName} to ${bundleDir}`);
if (codeMode.note !== null) console.log(codeMode.note.startsWith('already') ? codeMode.note : `${codeMode.note.replace('code mode: ', 'mounted ')} from dsh's ptc preset (code mode: tools run via run_code; pass --no-ptc for plain tool calls)`);

if (legacyExists) {
  // dsh 0.1.7+ no longer reads .agent-presets/; the old copy is dead weight.
  removeTree(legacyDir);
  console.log(`removed the old 0.1.5 preset folder ${legacyDir} (this dsh no longer reads it)`);
}

const installCommand = ['plugin', '--profile', profile, 'add', `link:${bundleDir}`];
if (noInstall) {
  console.log(`Next: dsh ${installCommand.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')}`);
  process.exit(0);
}
if (installedInProfile()) {
  console.log(`${bundleName} is already installed in profile "${profile}" (linked, so the new files apply on restart)`);
} else if (!dsh(installCommand)) {
  fail(`could not install the preset bundle; run: dsh ${installCommand.join(' ')}`);
}
console.log('Next: restart dsh, start a NEW session, and pick "Hypercompact" in the preset picker before the first message.');

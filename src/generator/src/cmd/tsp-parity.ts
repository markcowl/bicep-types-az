// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
import { execFile } from 'child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { buildIndex, readTypesJson, writeIndexJson } from '@azure/bicep-types';
import { Change } from '../diff/changes';
import { compareGenerated } from '../diff/snapshot';

const rootDir = path.resolve(__dirname, '../../../..');

const args = yargs(hideBin(process.argv)).strict()
  .option('specs-dir', { type: 'string', demandOption: true, desc: 'azure-rest-api-specs checkout with TypeSpec dependencies installed' })
  .option('correlation', { type: 'string', default: path.join(rootDir, 'src/generator/tsp-parity/correlation.json'), desc: 'Folder to TypeSpec project correlation (a typespec-bicep-parity findings.json or tsp-parity/correlation.json)' })
  .option('generated-dir', { type: 'string', default: path.join(rootDir, 'generated'), desc: 'Baseline generated folder' })
  .option('emitter-dir', { type: 'string', default: path.join(rootDir, 'src/typespec-bicep'), desc: 'Built typespec-bicep package' })
  .option('out-dir', { type: 'string', default: path.join(os.tmpdir(), 'bicep-tsp-parity'), desc: 'Working and report directory' })
  .option('folders', { type: 'string', desc: 'Comma-separated generated folders to check (default: every folder with compared versions)' })
  .option('fallbacks', { type: 'string', choices: ['known-issues', 'none'], default: 'known-issues' })
  .option('concurrency', { type: 'number', default: Math.max(1, Math.min(8, Math.floor(os.cpus().length / 2))), desc: 'Parallel TypeSpec compilations' })
  .option('reuse', { type: 'boolean', default: false, desc: 'Reuse existing emitter output in out-dir' })
  .option('baseline', { type: 'string', desc: 'Accepted differences (from --write-baseline); exit 1 when a folder gains a difference or an error' })
  .option('write-baseline', { type: 'string', desc: 'Write the differences of this run as the accepted baseline' })
  .parseSync();

type FolderEntry = { folder: string; projects: { dir: string }[]; comparedVersions: string[] };
type FolderResult = {
  folder: string;
  versions: string[];
  projects: string[];
  error?: string;
  emitted: number;
  compared: number;
  changes: Change[];
};

function listFiles(dir: string, name: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir).flatMap(entry => {
    const full = path.join(dir, entry);
    return statSync(full).isDirectory() ? listFiles(full, name) : entry === name ? [full] : [];
  });
}

/** Stage the emitter inside the specs checkout so it shares the checkout's compiler and ARM library instances. */
function stageEmitter(specsDir: string, emitterDir: string) {
  // Unique per run so concurrent runs against one checkout don't remove each other's stage.
  const stage = path.join(specsDir, `.bicep-emitter-stage-${process.pid}`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  cpSync(path.join(emitterDir, 'dist'), path.join(stage, 'dist'), { recursive: true });
  cpSync(path.join(emitterDir, 'package.json'), path.join(stage, 'package.json'));
  cpSync(path.join(emitterDir, 'node_modules/@azure/bicep-types'), path.join(stage, 'node_modules/@azure/bicep-types'), { recursive: true });
  return stage;
}

async function emit(specsDir: string, stage: string, projectDir: string, outputDir: string) {
  const tsp = path.join(specsDir, 'node_modules/@typespec/compiler/cmd/tsp.js');
  // Same invocation as the generator (src/cmd/generate.ts runTypeSpec): the project directory and its tspconfig.
  const result = await new Promise<{ code: number; text: string }>(resolve => execFile(process.execPath, [
    tsp, 'compile', projectDir, '--emit', stage, '--option', `@azure-tools/typespec-bicep.emitter-output-dir=${outputDir}`,
    '--option', `@azure-tools/typespec-bicep.fallbacks=${args.fallbacks}`, '--option', '@azure-tools/typespec-bicep.emit-plan=true',
  ], { cwd: projectDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ code: err ? 1 : 0, text: `${stdout}${stderr}` })));
  // Spec-level errors can still leave emitter output; only report a failure when nothing was written.
  if (result.code === 0 || listFiles(outputDir, 'types.json').length) {
    return undefined;
  }
  return result.text.split('\n').filter(l => /error/i.test(l)).slice(0, 5).join('\n') || result.text.slice(-2000);
}

/** Runs tasks with at most `limit` in flight. */
function limiter(limit: number) {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= limit) {
      await new Promise<void>(resolve => queue.push(resolve));
    }
    active++;
    try {
      return await task();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}
const limit = limiter(args.concurrency);
function indexReader(files: { relativePath: string; content: string }[]) {
  const contents = new Map(files.map(f => [f.relativePath, f.content]));
  const index = buildIndex(files.map(f => ({ relativePath: f.relativePath, types: readTypesJson(f.content) })), () => undefined);
  contents.set('index.json', writeIndexJson(index));
  return (file: string) => {
    const value = contents.get(file);
    if (value === undefined) {
      throw new Error(`Missing ${file}`);
    }
    return value;
  };
}

function versionFiles(baseDir: string, versions: Set<string>) {
  return listFiles(baseDir, 'types.json')
    .map(file => path.relative(baseDir, file).replace(/\\/g, '/'))
    .filter(rel => versions.has(rel.split('/').slice(-2)[0] ?? ''))
    .map(relativePath => ({ relativePath, content: readFileSync(path.join(baseDir, relativePath), 'utf8') }));
}

async function checkFolder(entry: FolderEntry, specsDir: string, stage: string): Promise<FolderResult> {
  const versions = new Set(entry.comparedVersions);
  const outRoot = path.join(args['out-dir'], 'emitted', entry.folder);
  const projects = entry.projects.map(p => p.dir);
  const result: FolderResult = { folder: entry.folder, versions: [...versions], projects, emitted: 0, compared: 0, changes: [] };
  if (!args.reuse) {
    rmSync(outRoot, { recursive: true, force: true });
    const errors = (await Promise.all(projects.map((dir, i) => limit(() => emit(specsDir, stage, path.join(specsDir, dir), path.join(outRoot, `${i}`)))))).filter(Boolean);
    if (errors.length === projects.length) {
      result.error = errors.join('\n');
      return result;
    }
  }
  // Each project writes <provider>/<version>/types.json; merge them under one tree keyed by project index.
  const after = versionFiles(outRoot, versions);
  const before = versionFiles(path.join(args['generated-dir'], entry.folder), versions);
  result.emitted = after.length;
  const strip = (files: typeof after) => files.map(f => ({ ...f, relativePath: f.relativePath.replace(/^\d+\//, (m) => projects.length > 1 ? m : '') }));
  // The semantic diff matches by resource name, so differing file layouts are fine.
  const report = compareGenerated(indexReader(before), indexReader(strip(after)), { has: () => true } as unknown as Set<string>);
  result.compared = report.compared;
  result.changes = report.changes;
  return result;
}

function summarize(results: FolderResult[]) {
  const lines = ['# TypeSpec emitter parity', '', `Fallbacks: \`${args.fallbacks}\``, '',
    '| Folder | Compared | Breaking | Review | Additive | Missing entries | Extra entries |', '| --- | --- | --- | --- | --- | --- | --- |'];
  for (const r of results) {
    const count = (pred: (c: Change) => boolean) => r.changes.filter(pred).length;
    lines.push(r.error
      ? `| ${r.folder} | error | | | | | |`
      : `| ${r.folder} | ${r.compared} | ${count(c => c.severity === 'breaking')} | ${count(c => c.severity === 'review')} | ${count(c => c.severity === 'additive')} | ${count(c => c.kind === 'entryRemoved')} | ${count(c => c.kind === 'entryAdded')} |`);
  }
  return lines.join('\n') + '\n';
}

const specsDir = path.resolve(args['specs-dir']);
const findings = JSON.parse(readFileSync(args.correlation, 'utf8')) as { folders: FolderEntry[] };
const wanted = args.folders ? new Set(args.folders.split(',')) : undefined;
const entries = findings.folders.filter(f => f.comparedVersions?.length && f.projects?.length && (!wanted || wanted.has(f.folder)));
mkdirSync(args['out-dir'], { recursive: true });
const stage = args.reuse ? '' : stageEmitter(specsDir, path.resolve(args['emitter-dir']));
if (stage) {
  writeFileSync(path.join(stage, 'none.yaml'), 'emit: []\n');
  process.on('exit', () => rmSync(stage, { recursive: true, force: true }));
}
const results: FolderResult[] = [];
const writeResults = () => {
  writeFileSync(path.join(args['out-dir'], 'parity.json'), JSON.stringify({ fallbacks: args.fallbacks, results }, null, 2));
  writeFileSync(path.join(args['out-dir'], 'parity.md'), summarize(results));
};
async function main() {
  let done = 0;
  await Promise.all(entries.map(async entry => {
    const started = Date.now();
    let r: FolderResult;
    try {
      r = await checkFolder(entry, specsDir, stage);
    } catch (err) {
      r = { folder: entry.folder, versions: entry.comparedVersions, projects: entry.projects.map(p => p.dir), error: String(err), emitted: 0, compared: 0, changes: [] };
    }
    results.push(r);
    results.sort((a, b) => a.folder.localeCompare(b.folder));
    writeResults();
    console.log(`[${++done}/${entries.length}] ${entry.folder}: ${r.error ? 'error' : `${r.compared} compared, ${r.changes.length} changes`} (${Math.round((Date.now() - started) / 1000)}s)`);
  }));
  console.log(`Wrote ${path.join(args['out-dir'], 'parity.md')}`);
  
  type Baseline = Record<string, string[]>;
  const changeKey = (c: Change) => `${c.kind} ${c.path}${'field' in c ? ` ${c.field}` : ''}${'value' in c ? ` ${c.value}` : ''}`;
  const toBaseline = (list: FolderResult[]): Baseline =>
    Object.fromEntries(list.map(r => [r.folder, r.error ? ['error'] : [...new Set(r.changes.map(changeKey))].sort()]));
  if (args['write-baseline']) {
    writeFileSync(args['write-baseline'], JSON.stringify(toBaseline(results), null, 1) + '\n');
  }
  if (args.baseline) {
    const accepted = JSON.parse(readFileSync(args.baseline, 'utf8')) as Baseline;
    const current = toBaseline(results);
    const lines: string[] = [];
    let regressions = 0;
    for (const [folder, keys] of Object.entries(current)) {
      const before = new Set(accepted[folder] ?? []);
      const added = keys.filter(k => !before.has(k));
      const fixed = [...before].filter(k => !keys.includes(k));
      regressions += added.length;
      if (added.length || fixed.length) {
        lines.push(`### ${folder}`, ...added.map(k => `- ❌ ${k}`), ...fixed.map(k => `- ✅ ${k}`), '');
      }
    }
    const summary = `# TypeSpec emitter parity vs. baseline\n\n${regressions} new difference(s).\n\n${lines.join('\n')}`;
    writeFileSync(path.join(args['out-dir'], 'regressions.md'), summary);
    console.log(summary);
    if (regressions > 0) {
      process.exitCode = 1;
    }
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 2;
});

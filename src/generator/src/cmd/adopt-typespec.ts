// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
import { existsSync, readdirSync } from 'fs';
import path from 'path';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { legacyOutputFolder } from '../pathData';
import { isTypeSpecEnabled } from '../config';
import { copyRecursive, defaultLogger, executeSynchronous, logOut } from '../utils';
import { rm } from 'fs/promises';

const rootDir = path.resolve(__dirname, '../../../..');

const args = yargs(hideBin(process.argv)).strict()
  .option('base-path', { type: 'string', demandOption: true, desc: 'Top-level spec folder moving to TypeSpec, e.g. "keyvault"' })
  .option('out-dir', { type: 'string', default: path.join(rootDir, 'generated'), desc: 'Generated types folder' })
  .parseSync();

// Keeps the AutoRest output of a base path in _legacy before it switches to TypeSpec, so the
// api-versions TypeSpec does not describe remain indexed (TypeSpec wins for the versions it emits).
executeSynchronous(async () => {
  const basePath = args['base-path'].toLowerCase();
  const outDir = path.resolve(args['out-dir']);
  const folders = readdirSync(outDir).filter(name => name.toLowerCase() === basePath || new RegExp(`^${basePath}_\\d+$`, 'i').test(name));
  if (folders.length === 0) {
    throw `No AutoRest output for '${basePath}' in ${outDir}`;
  }
  for (const folder of folders) {
    const target = path.join(outDir, legacyOutputFolder, folder);
    logOut(defaultLogger, `Moving ${folder} to ${path.relative(outDir, target)}${existsSync(target) ? ' (merging)' : ''}`);
    await copyRecursive(path.join(outDir, folder), target);
    await rm(path.join(outDir, folder), { recursive: true, force: true });
  }
  if (!isTypeSpecEnabled(basePath)) {
    logOut(defaultLogger, `Add '${basePath}: true' to useTypeSpec in src/generator/src/config.ts, then run generate with --path-prefix ${basePath}.`);
  }
});

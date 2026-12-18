// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.
import { legacyOutputFolder, typeSpecOutputFolder } from './pathData';

function versionKey(relativePath: string, folder: string) {
  const segments = relativePath.replace(/\\/g, '/').toLowerCase().split('/');
  // <folder>/<basePath>/<provider>/<apiVersion>/types.json
  return segments[0] === folder && segments.length === 5 ? [segments[1].replace(/_\d+$/, ''), segments[2], segments[3]].join('/') : undefined;
}

/**
 * Per-version merge of TypeSpec and AutoRest output. When a service moves to TypeSpec, its
 * AutoRest output is kept in `_legacy` so api-versions TypeSpec does not describe stay available.
 * The index takes the first file for each resource type in path order, which would let `_legacy`
 * shadow `_tsp`; exclude legacy files for every provider and api-version that TypeSpec emits.
 */
export function selectIndexedTypeFiles(relativePaths: string[]): string[] {
  const typeSpecVersions = new Set(relativePaths.map(p => versionKey(p, typeSpecOutputFolder)).filter(Boolean));
  return relativePaths.filter(p => {
    const legacy = versionKey(p, legacyOutputFolder);
    return !legacy || !typeSpecVersions.has(legacy);
  });
}

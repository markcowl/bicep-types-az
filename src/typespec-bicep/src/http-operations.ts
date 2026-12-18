// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { compilerAssert, getNamespaceFullName, Namespace, Operation, Program } from "@typespec/compiler";
import { unsafe_mutateSubgraphWithNamespace } from "@typespec/compiler/experimental";
import { Provider } from "@azure-tools/typespec-azure-resource-manager";
import { getHttpService, HttpOperation } from "@typespec/http";
import { getVersioningMutators } from "@typespec/versioning";

export interface RouteOperation {
  path: string;
  httpOperation: HttpOperation;
  operation: Operation;
}

/**
 * Every HTTP operation of a service at one API version (or the unversioned service).
 * Used only by the known-issue fallbacks, for routes that resolveArmResources does not report.
 *
 * Pass the namespace from resolveArmResources' own projection when available, so route
 * operations share its projected models instead of producing duplicate type definitions.
 */
export function getHttpOperations(program: Program, namespace: Namespace, version?: string, projectedNamespace?: Namespace): RouteOperation[] {
  let service = projectedNamespace ?? namespace;
  const mutators = projectedNamespace || version === undefined ? undefined : getVersioningMutators(program, namespace);
  if (mutators?.kind === "versioned") {
    const mutator = mutators.snapshots.find((snapshot) => snapshot.version.value === version)?.mutator;
    if (mutator) {
      const { type } = unsafe_mutateSubgraphWithNamespace(program, [mutator], namespace);
      compilerAssert(type.kind === "Namespace", "Versioned service must be a namespace");
      service = type;
    }
  }

  const [httpService] = getHttpService(program, service);
  return httpService.operations.map((httpOperation) => ({ path: httpOperation.path, httpOperation, operation: httpOperation.operation }));
}

/** The projected copy of `namespace` that resolveArmResources' results live in, if any. */
export function findProjectedNamespace(provider: Provider, namespace: Namespace): Namespace | undefined {
  const name = getNamespaceFullName(namespace);
  const starts = [
    ...(provider.resources ?? []).map((resource) => resource.type.namespace),
    ...(provider.providerOperations ?? []).map((operation) => operation.operation.interface?.namespace ?? operation.operation.namespace),
  ];
  for (const start of starts) {
    for (let current = start; current; current = current.namespace) {
      if (getNamespaceFullName(current) === name) {
        return current;
      }
    }
  }
  return undefined;
}

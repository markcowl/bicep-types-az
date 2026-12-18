// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Diagnostic, emitFile, EmitContext, listServices, Namespace, Program } from "@typespec/compiler";
import { getVersions } from "@typespec/versioning";
import { isArmProviderNamespace, Provider, resolveArmResources } from "@azure-tools/typespec-azure-resource-manager";
import { writeTypesJson, writeMarkdown } from "@azure/bicep-types";
import { BicepEmitterOptions, $lib } from "./lib.js";
import { getProviderDefinitions, ProviderDefinition } from "./resources.js";
import { generateTypes } from "./type-generator.js";
import { findProjectedNamespace, getHttpOperations } from "./http-operations.js";
import { join } from "path";

export { $lib } from "./lib.js";

/**
 * TypeSpec emitter entry point.
 *
 * For every ARM service and API version, resolves resources and operations with
 * resolveArmResources, maps them to Bicep resource types and functions, and writes
 * `{namespace}/{apiVersion}/types.json` and `types.md` (lower-cased).
 */
export async function $onEmit(context: EmitContext<BicepEmitterOptions>): Promise<void> {
  if (context.program.compilerOptions.noEmit || context.program.hasError()) {
    return;
  }

  const start = Date.now();
  const program = context.program;
  const outputDir = context.emitterOutputDir;
  const options = context.options;
  const report = createDiagnosticReporter(program);

  let unversioned: Provider | undefined;
  const getUnversionedProvider = () => (unversioned ??= resolveArmResources(program));

  const providerDefinitions: ProviderDefinition[] = [];
  const namespaces = getArmServiceNamespaces(program);
  let resolvedUnversioned = false;
  for (const namespace of namespaces) {
    const versions = getVersions(program, namespace)[1]?.getVersions() ?? [];
    if (versions.length > 0) {
      for (const version of versions) {
        const provider = resolveArmResources(program, { serviceVersions: [{ namespace, version }] });
        providerDefinitions.push(
          ...getProviderDefinitions(provider, {
            program,
            options,
            apiVersion: version.value,
            versionName: version.name,
            getUnversionedProvider,
            getRouteOperations: () => getHttpOperations(program, namespace, version.value, findProjectedNamespace(provider, namespace)),
            report,
          }),
        );
      }
      continue;
    }

    const apiVersion = getApiVersion(namespace);
    if (!apiVersion) {
      $lib.reportDiagnostic(program, { code: "missing-api-version", target: namespace, format: { resource: namespace.name } });
      continue;
    }
    if (!resolvedUnversioned) {
      resolvedUnversioned = true;
      providerDefinitions.push(...getProviderDefinitions(getUnversionedProvider(), { program, options, apiVersion, getRouteOperations: () => getHttpOperations(program, namespace), report }));
    }
  }

  const emitted = providerDefinitions.filter((definition) => Object.keys(definition.resourcesByType).length > 0 || definition.resourceActions.length > 0);
  if (emitted.length === 0) {
    $lib.reportDiagnostic(program, {
      code: "no-arm-resources",
      target: program.getGlobalNamespaceType(),
    });
    return;
  }

  for (const definition of emitted) {
    const { namespace, apiVersion } = definition;
    const outFolder = join(outputDir, `${namespace}/${apiVersion}`.toLowerCase());

    const types = generateTypes(program, definition);

    await emitFile(program, {
      path: join(outFolder, "types.json"),
      content: writeTypesJson(types),
    });

    await emitFile(program, {
      path: join(outFolder, "types.md"),
      content: writeMarkdown(types, `${namespace} @ ${apiVersion}`),
    });

    if (options["emit-plan"]) {
      await emitFile(program, {
        path: join(outFolder, "plan.json"),
        content: `${JSON.stringify({ namespace, apiVersion, entries: definition.plan }, undefined, 2)}\n`,
      });
    }
  }

  program.trace("typespec-bicep", `typespec-bicep took ${Date.now() - start}ms`);
}

/** ARM provider namespaces among the program's services (or anywhere, when there is no @service). */
function getArmServiceNamespaces(program: Program): Namespace[] {
  const services = listServices(program).map((service) => service.type);
  const candidates = services.length > 0 ? services : [...program.getGlobalNamespaceType().namespaces.values()];
  const result: Namespace[] = [];
  const visit = (namespace: Namespace) => {
    if (isArmProviderNamespace(program, namespace)) {
      result.push(namespace);
      return;
    }
    for (const child of namespace.namespaces.values()) {
      visit(child);
    }
  };
  candidates.forEach(visit);
  return result;
}

/** The same diagnostic for every API version is reported once. */
function createDiagnosticReporter(program: Program): (diagnostic: Diagnostic) => void {
  const seen = new Set<string>();
  return (diagnostic) => {
    const key = `${diagnostic.code}|${diagnostic.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      program.reportDiagnostic(diagnostic);
    }
  };
}

/**
 * The last member of the `Versions` enum in the namespace or its parents, for unversioned services.
 */
function getApiVersion(ns: Namespace | undefined): string | undefined {
  for (let current = ns; current; current = current.namespace) {
    const members = [...(current.enums.get("Versions")?.members.values() ?? [])];
    const lastMember = members.at(-1);
    if (lastMember) {
      const value = lastMember.value ?? lastMember.name;
      return typeof value === "string" ? value : String(value);
    }
  }
  return undefined;
}

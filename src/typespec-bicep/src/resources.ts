// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Diagnostic, Model, ModelProperty, Namespace, Operation, Program, Type } from "@typespec/compiler";
import { ScopeType } from "@azure/bicep-types";
import {
  getArmResource,
  isArmLibraryNamespace,
  isAzureResource,
  Provider,
  ResolvedResource,
} from "@azure-tools/typespec-azure-resource-manager";
import { Availability, getAvailabilityMap } from "@typespec/versioning";
import { getLroMetadata } from "@azure-tools/typespec-azure-core";
import type { HttpOperation } from "@typespec/http";
import { BicepEmitterOptions, $lib } from "./lib.js";
import type { RouteOperation } from "./http-operations.js";
import {
  expandParameterizedSegments,
  getConstantValue,
  getFullyQualifiedType,
  getScopeFromPath,
  getUnsupportedRequiredParameters,
  isPathParameter,
  isResourceInstancePath,
  matchesTypePattern,
  normalizeListActionName,
  normalizePath,
  parseProviderPath,
} from "./resource-helpers.js";

/**
 * Describes the scope path segments for an ARM resource type.
 */
export interface ResourceDescriptor {
  namespace: string;
  typeSegments: string[];
  apiVersion: string;
  readableScopes: ScopeType;
  writableScopes: ScopeType;
  constantName?: string;
}

/** Where a definition came from, recorded in plan.json. */
export type DefinitionSource = "resolved" | KnownIssueFallback;

/**
 * A single ARM resource definition extracted from the TypeSpec program.
 */
export interface ResourceDefinition {
  descriptor: ResourceDescriptor;
  /** The PUT request body. */
  putModel?: Model;
  /** The GET response body. */
  getModel?: Model;
  /** The name property on the resource, including any constraint decorators. */
  nameProperty?: ModelProperty;
  /** Emit the name as an unconstrained string (emitter option `relax-name-constraints`). */
  relaxNameConstraints?: boolean;
  /** The instance path the definition was built from. */
  path: string;
  source: DefinitionSource;
}

/**
 * An ARM resource or provider function (POST action). Provider functions have no type segments.
 */
export interface ResourceActionDefinition {
  actionName: string;
  descriptor: ResourceDescriptor;
  requestType?: Type;
  responseType?: Type;
  path: string;
  source: DefinitionSource;
}

/** A plan.json entry: every emitted or dropped resource and function, with the reason. */
export interface PlanEntry {
  kind: "resource" | "function" | "dropped-resource" | "dropped-operation";
  type: string;
  path: string;
  name?: string;
  readableScopes?: ScopeType;
  writableScopes?: ScopeType;
  source?: DefinitionSource;
  reason?: string;
}

/**
 * All resource definitions grouped by provider namespace and API version.
 */
export interface ProviderDefinition {
  namespace: string;
  apiVersion: string;
  resourcesByType: Record<string, ResourceDefinition[]>;
  resourceActions: ResourceActionDefinition[];
  plan: PlanEntry[];
}

/**
 * Route-based fallbacks for tracked library and spec issues. Each one is reported with a
 * `fallback-used` diagnostic and disabled by the `fallbacks: none` emitter option.
 */
export const knownIssueFallbacks = {
  "library-namespace": {
    issue: "Azure/typespec-azure#6313",
    title: "Resource model in an @armLibraryNamespace dropped from the versioned resolveArmResources result",
  },
  "parameterized-type": {
    issue: "Azure/typespec-azure#6317",
    title: "Resource type segment is an enum-valued path parameter",
  },
  "unregistered-resource": {
    issue: "PORO unregistered-resource (Azure/typespec-azure#5842)",
    title: "PUT or GET on a resource instance path that is not a registered lifecycle operation",
  },
  "function-owner": {
    issue: "PORO wrong-resource (Azure/typespec-azure#5842)",
    title: "POST action path whose parent is not the instance path of a resolved resource",
  },
} as const;

export type KnownIssueFallback = keyof typeof knownIssueFallbacks;

export interface ResolveOptions {
  program: Program;
  options: BicepEmitterOptions;
  apiVersion: string;
  /** The versioning enum member name for `apiVersion`, used to check availability for fallbacks. */
  versionName?: string;
  /** The declaration (unversioned) view, used by the library-namespace fallback. */
  getUnversionedProvider?: () => Provider;
  /** Every HTTP operation of this version, used by the route-based fallbacks. */
  getRouteOperations?: () => RouteOperation[];
  report: (diagnostic: Diagnostic) => void;
}

interface Candidate {
  typeKey: string;
  definition: ResourceDefinition;
}

interface PostOperation {
  path: string;
  httpOperation: HttpOperation;
  operation: Operation;
}

/**
 * Build Bicep provider definitions for one API version from resolveArmResources metadata.
 *
 * resolveArmResources decides which resources exist and which operations belong to them. The
 * mapping then reproduces what autorest.bicep generates from the equivalent swagger: a type per
 * resource with a PUT (or a GET that returns an ARM resource), scopes from the path prefix before
 * `/providers/`, the body from the PUT request and GET response, and a function per POST action.
 */
export function getProviderDefinitions(provider: Provider, context: ResolveOptions): ProviderDefinition[] {
  const { program, options, apiVersion } = context;
  const fallbacksEnabled = options.fallbacks !== "none";
  const plan: PlanEntry[] = [];
  const candidates: Candidate[] = [];
  const resources = provider.resources ?? [];
  const resolvedTypeKeys = new Set(resources.map((resource) => getResolvedTypeKey(resource)));
  const skippedOperations = new Set<Operation>();
  const providerOperations = (provider.providerOperations ?? []).map(withHttpPath);
  const providerOperationsByPath = new Map<string, typeof providerOperations>();
  for (const operation of providerOperations) {
    const key = normalizePath(operation.path);
    providerOperationsByPath.set(key, [...(providerOperationsByPath.get(key) ?? []), operation]);
  }

  function report(diagnostic: Parameters<typeof $lib.createDiagnostic>[0]) {
    context.report($lib.createDiagnostic(diagnostic));
  }

  function useFallback(fallback: KnownIssueFallback, detail: string, target: Type | undefined): boolean {
    if (!fallbacksEnabled) {
      return false;
    }
    const { issue, title } = knownIssueFallbacks[fallback];
    report({ code: "fallback-used", target: target ?? program.getGlobalNamespaceType(), format: { fallback: title, issue, detail } });
    return true;
  }

  function getNamespace(namespace: string): string {
    const casing = options["namespace-casing"];
    if (casing) {
      for (const [key, value] of Object.entries(casing)) {
        if (key.toLowerCase() === namespace.toLowerCase()) {
          return value;
        }
      }
    }
    return namespace;
  }

  function hasCasingOverride(namespace: string): boolean {
    return Object.keys(options["namespace-casing"] ?? {}).some((key) => key.toLowerCase() === namespace.toLowerCase());
  }

  function drop(type: string, path: string, reason: string, target: Type) {
    plan.push({ kind: "dropped-resource", type, path, reason });
    report({ code: "resource-filtered", target, format: { type, path, reason } });
  }

  function isEligible(operation: { path: string; httpOperation: HttpOperation; operation: Operation }): boolean {
    const unsupported = getUnsupportedRequiredParameters(operation.httpOperation);
    if (unsupported.length === 0) {
      return true;
    }
    if (!skippedOperations.has(operation.operation)) {
      skippedOperations.add(operation.operation);
      const verb = operation.httpOperation.verb.toUpperCase();
      plan.push({ kind: "dropped-operation", type: verb, path: operation.path, reason: `required ${unsupported.join(", ")}` });
      report({ code: "operation-skipped", target: operation.operation, format: { verb, path: operation.path, parameters: unsupported.join(", ") } });
    }
    return false;
  }

  function isIncluded(type: string): boolean {
    return (options.include ?? []).some((pattern) => matchesTypePattern(type, pattern));
  }

  function isExcluded(type: string): boolean {
    return (options.exclude ?? []).some((pattern) => matchesTypePattern(type, pattern));
  }

  function addResource(resource: ResolvedResource, source: DefinitionSource) {
    const namespace = getNamespace(resource.resourceType.provider);
    const type = `${namespace}/${resource.resourceType.types.join("/")}`;
    const path = resource.resourceInstancePath;

    if (isExcluded(type)) {
      drop(type, path, "excluded by the 'exclude' emitter option", resource.type);
      return;
    }
    if (isPathParameter(namespace)) {
      drop(type, path, "the provider namespace is a path parameter", resource.type);
      return;
    }
    if (!namespace || resource.resourceType.types.length === 0) {
      drop(type, path, "the instance path has no provider namespace and resource type", resource.type);
      return;
    }

    const lifecycle = resource.operations.lifecycle;
    const instancePath = normalizePath(path);
    const associated = [...(resource.associatedOperations ?? []).map(withHttpPath), ...(providerOperationsByPath.get(instancePath) ?? [])].filter(
      (operation) => normalizePath(operation.path) === instancePath,
    );
    let reads = (lifecycle.read ?? []).map(withHttpPath).filter((operation) => operation.httpOperation.verb === "get" && isEligible(operation));
    let puts = [...(lifecycle.createOrUpdate ?? []), ...(lifecycle.update ?? [])]
      .map(withHttpPath)
      .filter((operation) => operation.httpOperation.verb === "put" && isEligible(operation));
    const associatedReads = reads.length === 0 ? associated.filter((operation) => operation.httpOperation.verb === "get" && isEligible(operation)) : [];
    const associatedPuts = puts.length === 0 ? associated.filter((operation) => operation.httpOperation.verb === "put" && isEligible(operation)) : [];
    if (associatedReads.length + associatedPuts.length > 0) {
      const verbs = [...associatedPuts, ...associatedReads].map((operation) => operation.httpOperation.verb.toUpperCase()).join(" and ");
      if (useFallback("unregistered-resource", `using the ${verbs} on '${path}' as lifecycle operations of '${type}'`, resource.type)) {
        reads = [...reads, ...associatedReads];
        puts = [...puts, ...associatedPuts];
      }
    }
    const getModel = reads.length > 0 ? (getResponseModel(reads[0]) ?? resource.type) : undefined;

    if (puts.length === 0 && !(getModel && isResourceModel(program, getModel))) {
      if (!(reads.length > 0 && isIncluded(type))) {
        drop(type, path, describeMissingResourceOperations(resource, reads.length > 0), resource.type);
        return;
      }
    }

    let typeSegmentSets = [resource.resourceType.types];
    if (resource.resourceType.types.some(isPathParameter)) {
      const operations = [...reads, ...puts].map((operation) => operation.httpOperation);
      const expanded = expandParameterizedSegments(resource.resourceType.types, operations);
      if (expanded.some((segments) => segments.some(isPathParameter)) || !useFallback("parameterized-type", `expanded '${type}' into ${expanded.length} resource types`, resource.type)) {
        drop(type, path, "a resource type segment is a path parameter", resource.type);
        return;
      }
      typeSegmentSets = expanded;
    }

    const constantName = getConstantName(resource, [...puts, ...reads]);
    if (constantName === null) {
      drop(type, path, "the resource name segment is not alphanumeric", resource.type);
      return;
    }

    let readableScopes = ScopeType.None;
    for (const operation of reads) {
      readableScopes |= getScopeFromPath(operation.path);
    }
    let writableScopes = ScopeType.None;
    for (const operation of puts) {
      writableScopes |= getScopeFromPath(operation.path);
    }

    // autorest takes the namespace and type segment casing from the operation path.
    const route = puts[0] ?? reads[0];
    const routing = route ? (parseProviderPath(route.path)?.routingSegments ?? []) : [];
    const routeTypes = routing.slice(1).filter((_, index) => index % 2 === 0);
    const routeCasedNamespace = routing[0]?.toLowerCase() === namespace.toLowerCase() && !hasCasingOverride(namespace) ? routing[0] : namespace;
    for (const declaredSegments of typeSegmentSets) {
      const typeSegments = declaredSegments.map((segment, index) => (routeTypes[index]?.toLowerCase() === segment.toLowerCase() ? routeTypes[index] : segment));
      const fullType = `${routeCasedNamespace}/${typeSegments.join("/")}`;
      candidates.push({
        typeKey: fullType.toLowerCase(),
        definition: {
          descriptor: { namespace: routeCasedNamespace, typeSegments, apiVersion, readableScopes, writableScopes, constantName },
          putModel: puts.length > 0 ? getRequestModel(puts[0]) : undefined,
          getModel,
          nameProperty: getNameParameter([...puts, ...reads]) ?? resource.type.properties.get("name") ?? getModel?.properties.get("name"),
          relaxNameConstraints: (options["relax-name-constraints"] ?? []).some((pattern) => matchesTypePattern(fullType, pattern)),
          path: puts[0]?.path ?? reads[0]?.path ?? path,
          source,
        },
      });
    }
  }

  for (const resource of resources) {
    addResource(resource, "resolved");
  }

  if (fallbacksEnabled && context.getUnversionedProvider) {
    for (const resource of getLibraryNamespaceResources(program, context, resolvedTypeKeys)) {
      if (useFallback("library-namespace", `using the declaration view of '${getResolvedTypeKey(resource)}' for ${apiVersion}`, resource.type)) {
        addResource(resource, "library-namespace");
      }
    }
  }

  const routeOperations = fallbacksEnabled ? getUncoveredRouteOperations() : [];
  addUnregisteredResources([...providerOperations, ...routeOperations]);

  const functions = getFunctions();

  return buildProviderDefinitions();

  /** HTTP operations of this version that resolveArmResources does not report at all. */
  function getUncoveredRouteOperations(): RouteOperation[] {
    if (!context.getRouteOperations) {
      return [];
    }
    const covered = new Set<string>();
    const cover = (operation: { httpOperation: HttpOperation }) => covered.add(getOperationKey(operation));
    for (const resource of resources) {
      const lifecycle = resource.operations.lifecycle;
      [lifecycle.read, lifecycle.createOrUpdate, lifecycle.update, lifecycle.delete, lifecycle.checkExistence].forEach((operations) => operations?.forEach(cover));
      // A PUT written as an action (for example ActionSync with @put) is a resource for autorest, so leave it uncovered.
      resource.operations.actions.filter((operation) => operation.httpOperation.verb !== "put").forEach(cover);
      resource.operations.lists.forEach(cover);
      resource.associatedOperations?.forEach(cover);
    }
    providerOperations.forEach(cover);
    return context.getRouteOperations().filter((operation) => !covered.has(getOperationKey(operation)));
  }

  /**
   * F2/F3: a PUT, or a GET returning an ARM resource, on an instance path with no resolved resource
   * becomes a resource, as autorest would generate it from the equivalent swagger path.
   */
  function addUnregisteredResources(operations: { path: string; httpOperation: HttpOperation; operation: Operation }[]) {
    const instancePaths = new Set(resources.map((resource) => normalizePath(resource.resourceInstancePath)));
    const byPath = new Map<string, typeof operations>();
    for (const operation of operations) {
      const verb = operation.httpOperation.verb;
      const key = normalizePath(operation.path);
      if ((verb === "put" || verb === "get") && isResourceInstancePath(operation.path) && !instancePaths.has(key)) {
        byPath.set(key, [...(byPath.get(key) ?? []), operation]);
      }
    }

    for (const atPath of byPath.values()) {
      const put = atPath.find((operation) => operation.httpOperation.verb === "put" && isEligible(operation));
      const read = atPath.find((operation) => operation.httpOperation.verb === "get" && isEligible(operation));
      const getModel = read ? getResponseModel(read) : undefined;
      if (!put && !(getModel && isResourceModel(program, getModel))) {
        continue;
      }

      const route = (put ?? read)!;
      const parsed = parseResourcePath(route.path, atPath.map((operation) => operation.httpOperation));
      if (!parsed) {
        const reason = "the path has no resolvable provider namespace and resource type segments";
        plan.push({ kind: "dropped-operation", type: route.httpOperation.verb.toUpperCase(), path: route.path, reason });
        report({ code: "unmapped-path", target: route.operation, format: { verb: route.httpOperation.verb.toUpperCase(), path: route.path, reason } });
        continue;
      }
      const namespace = getNamespace(parsed.namespace);
      const type = `${namespace}/${parsed.typeSegments[0].join("/")}`;
      if (isExcluded(type)) {
        continue;
      }
      const fallback: KnownIssueFallback = parsed.parameterized ? "parameterized-type" : "unregistered-resource";
      const verbs = [put, read].filter((operation) => operation !== undefined).map((operation) => operation.httpOperation.verb.toUpperCase()).join(" and ");
      if (!useFallback(fallback, `generating ${parsed.typeSegments.map((segments) => `'${namespace}/${segments.join("/")}'`).join(", ")} from the ${verbs} on '${route.path}'`, route.operation)) {
        drop(type, route.path, `the ${verbs} is not attached to a resolved ARM resource`, route.operation);
        continue;
      }

      const scope = getScopeFromPath(route.path);
      const putModel = put ? getRequestModel(put) : undefined;
      for (const typeSegments of parsed.typeSegments) {
        const fullType = `${namespace}/${typeSegments.join("/")}`;
        candidates.push({
          typeKey: fullType.toLowerCase(),
          definition: {
            descriptor: {
              namespace,
              typeSegments,
              apiVersion,
              readableScopes: read ? scope : ScopeType.None,
              writableScopes: put ? scope : ScopeType.None,
              constantName: parsed.constantName,
            },
            putModel,
            getModel,
            nameProperty: getNameParameter(atPath) ?? (getModel ?? putModel)?.properties.get("name"),
            relaxNameConstraints: (options["relax-name-constraints"] ?? []).some((pattern) => matchesTypePattern(fullType, pattern)),
            path: route.path,
            source: fallback,
          },
        });
      }
    }
  }

  function getFunctions(): ResourceActionDefinition[] {
    const ownersByPath = new Map<string, ResolvedResource>();
    for (const resource of resources) {
      ownersByPath.set(normalizePath(resource.resourceInstancePath), resource);
    }

    const posts: PostOperation[] = [];
    const seen = new Set<string>();
    const addPost = (armOperation: { httpOperation: HttpOperation; operation: Operation }) => {
      const operation = withHttpPath(armOperation);
      const key = `${normalizePath(operation.path)}|${operation.httpOperation.verb}`;
      if (operation.httpOperation.verb === "post" && !seen.has(key)) {
        seen.add(key);
        posts.push(operation);
      }
    };
    for (const resource of resources) {
      resource.operations.actions.forEach(addPost);
      resource.operations.lists.forEach(addPost);
      resource.associatedOperations?.forEach(addPost);
    }
    providerOperations.forEach(addPost);
    routeOperations.forEach(addPost);

    const result: ResourceActionDefinition[] = [];
    const emitted = new Set<string>();
    for (const post of posts) {
      if (!isEligible(post)) {
        continue;
      }
      const verb = "POST";
      const parsed = parseProviderPath(post.path);
      const routing = parsed?.routingSegments ?? [];
      const actionName = routing.at(-1);
      if (!parsed || routing.length < 2 || !actionName || isPathParameter(actionName) || isPathParameter(routing[0])) {
        plan.push({ kind: "dropped-operation", type: verb, path: post.path, reason: "not a provider or resource action path" });
        report({ code: "unmapped-path", target: post.operation, format: { verb, path: post.path, reason: "not a provider or resource action path" } });
        continue;
      }

      let owners: { namespace: string; typeSegments: string[] }[];
      let source: DefinitionSource = "resolved";
      if (routing.length === 2) {
        owners = [{ namespace: getNamespace(routing[0]), typeSegments: [] }];
      } else {
        const parentPath = post.path.substring(0, post.path.lastIndexOf("/"));
        const owner = ownersByPath.get(normalizePath(parentPath));
        if (owner) {
          const segmentSets = owner.resourceType.types.some(isPathParameter)
            ? expandParameterizedSegments(owner.resourceType.types, [post.httpOperation])
            : [owner.resourceType.types];
          owners = segmentSets.map((typeSegments) => ({ namespace: getNamespace(owner.resourceType.provider), typeSegments }));
        } else {
          const fromPath = parseResourcePath(parentPath, [post.httpOperation]);
          const ownerType = fromPath ? `${fromPath.namespace}/${fromPath.typeSegments[0].join("/")}` : parentPath;
          if (!fromPath || !useFallback("function-owner", `attaching '${actionName}' to '${ownerType}' from its path`, post.operation)) {
            const reason = "the action path's parent is not the instance path of a resolved resource";
            plan.push({ kind: "dropped-operation", type: verb, path: post.path, reason });
            report({ code: "unmapped-path", target: post.operation, format: { verb, path: post.path, reason } });
            continue;
          }
          owners = fromPath.typeSegments.map((typeSegments) => ({ namespace: getNamespace(fromPath.namespace), typeSegments }));
          source = "function-owner";
        }
      }

      const name = normalizeListActionName(actionName);
      for (const owner of owners) {
        const ownerType = getFullyQualifiedType(owner);
        const key = `${ownerType}|${name}`.toLowerCase();
        if (emitted.has(key) || isExcluded(ownerType)) {
          continue;
        }
        emitted.add(key);
        result.push({
          actionName: name,
          descriptor: {
            ...owner,
            apiVersion,
            readableScopes: ScopeType.None,
            writableScopes: getScopeFromPath(post.path),
          },
          requestType: getRequestType(post.httpOperation),
          responseType: getResponseType(post.httpOperation) ?? getLroFinalResult(program, post.httpOperation),
          path: post.path,
          source,
        });
      }
    }
    return result;
  }

  function buildProviderDefinitions(): ProviderDefinition[] {
    const providers = new Map<string, ProviderDefinition>();
    const getProvider = (namespace: string) => {
      const key = namespace.toLowerCase();
      let definition = providers.get(key);
      if (!definition) {
        definition = { namespace, apiVersion, resourcesByType: {}, resourceActions: [], plan: [] };
        providers.set(key, definition);
      }
      return definition;
    };

    const byType = new Map<string, Candidate[]>();
    for (const candidate of candidates) {
      byType.set(candidate.typeKey, [...(byType.get(candidate.typeKey) ?? []), candidate]);
    }
    for (const [typeKey, group] of byType) {
      const definitions = collapseDefinitions(group.map((candidate) => candidate.definition));
      const providerDefinition = getProvider(definitions[0].descriptor.namespace);
      providerDefinition.resourcesByType[typeKey] = definitions;
      for (const definition of definitions) {
        providerDefinition.plan.push({
          kind: "resource",
          type: getFullyQualifiedType(definition.descriptor),
          path: definition.path,
          name: definition.descriptor.constantName,
          readableScopes: definition.descriptor.readableScopes,
          writableScopes: definition.descriptor.writableScopes,
          source: definition.source,
        });
      }
    }

    for (const action of functions) {
      const providerDefinition = getProvider(action.descriptor.namespace);
      providerDefinition.resourceActions.push(action);
      providerDefinition.plan.push({
        kind: "function",
        type: getFullyQualifiedType(action.descriptor),
        path: action.path,
        name: action.actionName,
        source: action.source,
      });
    }

    const all = [...providers.values()];
    if (all.length > 0) {
      for (const entry of plan) {
        const namespace = parseProviderPath(entry.path)?.routingSegments[0]?.toLowerCase();
        (providers.get(namespace ?? "") ?? all[0]).plan.push(entry);
      }
    }
    return all;
  }
}

/**
 * Merge definitions of one resource type the way autorest.bicep does: constant-name variants with
 * the same bodies as a single parameterized definition at the same parent path merge into it, and
 * definitions with the same name at different scopes merge their scopes.
 */
export function collapseDefinitions(definitions: ResourceDefinition[]): ResourceDefinition[] {
  const byParentPath = new Map<string, ResourceDefinition[]>();
  for (const definition of definitions) {
    const parent = normalizePath(definition.path.substring(0, definition.path.lastIndexOf("/") + 1));
    byParentPath.set(parent, [...(byParentPath.get(parent) ?? []), definition]);
  }

  const deduplicated: ResourceDefinition[] = [];
  for (const atPath of byParentPath.values()) {
    const parameterized = atPath.filter((definition) => definition.descriptor.constantName === undefined);
    const comparable = (select: (definition: ResourceDefinition) => Model | undefined) =>
      new Set(atPath.map(select).filter((model) => model !== undefined)).size < 2;
    if (parameterized.length === 1 && comparable((definition) => definition.putModel) && comparable((definition) => definition.getModel)) {
      let readableScopes = ScopeType.None;
      let writableScopes = ScopeType.None;
      for (const definition of atPath) {
        readableScopes |= definition.descriptor.readableScopes;
        writableScopes |= definition.descriptor.writableScopes;
      }
      deduplicated.push({
        ...parameterized[0],
        descriptor: { ...parameterized[0].descriptor, readableScopes, writableScopes },
        putModel: atPath.find((definition) => definition.putModel)?.putModel,
        getModel: atPath.find((definition) => definition.getModel)?.getModel,
      });
    } else {
      deduplicated.push(...atPath);
    }
  }

  const byName = new Map<string, ResourceDefinition>();
  for (const definition of deduplicated) {
    const name = definition.descriptor.constantName ?? "";
    const existing = byName.get(name);
    if (existing) {
      byName.set(name, {
        ...existing,
        descriptor: {
          ...existing.descriptor,
          readableScopes: existing.descriptor.readableScopes | definition.descriptor.readableScopes,
          writableScopes: existing.descriptor.writableScopes | definition.descriptor.writableScopes,
        },
      });
    } else {
      byName.set(name, definition);
    }
  }
  return [...byName.values()];
}

function getResolvedTypeKey(resource: ResolvedResource): string {
  return `${resource.resourceType.provider}/${resource.resourceType.types.join("/")}`.toLowerCase();
}

/** A model that autorest would treat as a resource: registered with the ARM library or derived from an `x-ms-azure-resource` base. */
function isResourceModel(program: Program, model: Model): boolean {
  for (let current: Model | undefined = model; current; current = current.baseModel) {
    if (getArmResource(program, current) || isAzureResource(program, current)) {
      return true;
    }
  }
  return false;
}

function describeMissingResourceOperations(resource: ResolvedResource, hasRead: boolean): string {
  const lifecycle = resource.operations.lifecycle;
  if (hasRead) {
    return "it has no PUT and its GET does not return an ARM resource";
  }
  if (lifecycle.delete?.length && !lifecycle.update?.length) {
    return "it has only a DELETE (no PUT or GET)";
  }
  if (lifecycle.update?.length) {
    return "it has a PATCH but no PUT or GET";
  }
  if (resource.operations.lists.length || resource.operations.actions.length) {
    return "it has only list or action operations (no PUT or GET)";
  }
  return "it has no PUT or GET";
}

/**
 * The constant name of a resource, from a literal last path segment or a single-valued name
 * parameter. Undefined when the name is parameterized; null when the literal is not alphanumeric.
 */
function getConstantName(resource: ResolvedResource, operations: { httpOperation: HttpOperation }[]): string | undefined | null {
  const last = resource.resourceInstancePath.split("/").filter(Boolean).at(-1) ?? "";
  if (!isPathParameter(last)) {
    return /^[a-zA-Z0-9]*$/.test(last) ? last : null;
  }

  const parameterName = last.slice(1, -1);
  for (const operation of operations) {
    const parameter = operation.httpOperation.parameters.parameters.find(
      (candidate) => candidate.type === "path" && (candidate.name === parameterName || candidate.param.name === parameterName),
    );
    if (parameter) {
      return getConstantValue(parameter.param.type);
    }
  }
  const key = resource.singleton?.keyValue;
  return typeof key === "string" ? key : undefined;
}

/** Namespace, type segments (expanded for enum-valued type parameters) and constant name from an instance path. */
function parseResourcePath(
  path: string,
  operations: HttpOperation[],
): { namespace: string; typeSegments: string[][]; parameterized: boolean; constantName?: string } | undefined {
  const parsed = parseProviderPath(path);
  const routing = parsed?.routingSegments ?? [];
  if (routing.length < 3 || routing.length % 2 === 0 || isPathParameter(routing[0])) {
    return undefined;
  }
  const typeSegments = routing.slice(1).filter((_, index) => index % 2 === 0);
  const expanded = expandParameterizedSegments(typeSegments, operations);
  if (expanded.some((segments) => segments.some(isPathParameter))) {
    return undefined;
  }
  const last = routing.at(-1)!;
  const constantName = isPathParameter(last) ? undefined : last;
  return { namespace: routing[0], typeSegments: expanded, parameterized: typeSegments.some(isPathParameter), constantName };
}

/** The path parameter that names the resource; autorest takes the name type from it rather than from the model. */
function getNameParameter(operations: { path: string; httpOperation: HttpOperation }[]): ModelProperty | undefined {
  for (const operation of operations) {
    const last = operation.path.split("/").filter(Boolean).at(-1) ?? "";
    if (!isPathParameter(last)) {
      continue;
    }
    const parameterName = last.slice(1, -1);
    const parameter = operation.httpOperation.parameters.parameters.find(
      (candidate) => candidate.type === "path" && (candidate.name === parameterName || candidate.param.name === parameterName),
    );
    if (parameter) {
      return parameter.param;
    }
  }
  return undefined;
}

function getOperationKey(operation: { httpOperation: HttpOperation }): string {
  return `${operation.httpOperation.verb}|${normalizePath(operation.httpOperation.path)}`;
}

/**
 * F1: resources whose model is in an @armLibraryNamespace and available in this version, but that
 * the versioned resolution dropped (Azure/typespec-azure#6313).
 */
function getLibraryNamespaceResources(program: Program, context: ResolveOptions, resolvedTypeKeys: Set<string>): ResolvedResource[] {
  const candidates = (context.getUnversionedProvider?.().resources ?? []).filter(
    (resource) => !resolvedTypeKeys.has(getResolvedTypeKey(resource)) && isInLibraryNamespace(program, resource.type.namespace),
  );
  return candidates.filter((resource) => isAvailable(program, resource.type, context.versionName));
}

function isInLibraryNamespace(program: Program, namespace: Namespace | undefined): boolean {
  for (let current = namespace; current; current = current.namespace) {
    if (isArmLibraryNamespace(program, current)) {
      return true;
    }
  }
  return false;
}

function isAvailable(program: Program, type: Model, versionName: string | undefined): boolean {
  if (!versionName) {
    return true;
  }
  const availability = getAvailabilityMap(program, type)?.get(versionName);
  return availability === undefined || availability === Availability.Added || availability === Availability.Available;
}

/** ArmResourceOperation.path is the resource-relative path for provider operations; Bicep maps HTTP routes. */
function withHttpPath<T extends { httpOperation: HttpOperation }>(operation: T): T & { path: string } {
  return { ...operation, path: operation.httpOperation.path };
}

function getRequestType(operation: HttpOperation): Type | undefined {
  const body = operation.parameters.body?.type;
  return body && body.kind !== "Intrinsic" ? body : undefined;
}

function getRequestModel(operation: { httpOperation: HttpOperation }): Model | undefined {
  const body = operation.httpOperation.parameters.body?.type;
  return body?.kind === "Model" ? body : undefined;
}

/** A long-running action without a response body returns its final result (swagger final-state-schema). */
function getLroFinalResult(program: Program, operation: HttpOperation): Type | undefined {
  const finalResult = getLroMetadata(program, operation.operation)?.finalResult;
  return finalResult && finalResult !== "void" ? finalResult : undefined;
}

function getResponseModel(operation: { httpOperation: HttpOperation }): Model | undefined {
  const type = getResponseType(operation.httpOperation);
  return type?.kind === "Model" ? type : undefined;
}

/**
 * Get the response body type from the first successful response with a body.
 */
function getResponseType(operation: HttpOperation): Type | undefined {
  for (const response of operation.responses) {
    const statusCodes = response.statusCodes;
    const isSuccess =
      typeof statusCodes === "number"
        ? statusCodes >= 200 && statusCodes < 300
        : statusCodes !== "*" && statusCodes.start < 300 && statusCodes.end >= 200;
    if (!isSuccess) {
      continue;
    }

    for (const content of response.responses) {
      if (content.body) {
        return content.body.type;
      }
    }
  }
  return undefined;
}
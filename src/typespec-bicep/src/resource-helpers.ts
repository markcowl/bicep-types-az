// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { All, ScopeType } from "@azure/bicep-types";
import type { Enum, Type } from "@typespec/compiler";
import type { HttpOperation } from "@typespec/http";
import type { ResourceDescriptor } from "./resources.js";

/**
 * Get the fully qualified resource type string (e.g. "Microsoft.Storage/storageAccounts").
 */
export function getFullyQualifiedType(descriptor: Pick<ResourceDescriptor, "namespace" | "typeSegments">): string {
  return [descriptor.namespace, ...descriptor.typeSegments].join("/");
}

export function isPathParameter(segment: string): boolean {
  return segment.startsWith("{") && segment.endsWith("}");
}

function getSegments(path: string): string[] {
  return path.split("/").filter(Boolean);
}

export function isResourceInstancePath(path: string): boolean {
  return getSegments(path).at(-1)?.startsWith("{") === true;
}

/**
 * Normalize a path for identity comparisons: case-insensitive, with path parameter names erased.
 * resolveArmResources may name a parameter after the model key while HTTP uses another name.
 */
export function normalizePath(path: string): string {
  return `/${getSegments(path).join("/")}`.replace(/\{[^}]*\}/g, "{}").toLowerCase();
}

/**
 * The parts of an ARM path around its final `/providers/` segment, matching autorest.bicep:
 * `parentScope` is everything before it and `routingSegments` is `{namespace}/{type}/{name}/...`.
 */
export interface ProviderPath {
  parentScope: string;
  routingSegments: string[];
}

export function parseProviderPath(path: string): ProviderPath | undefined {
  const segments = getSegments(path);
  for (let index = segments.length - 2; index >= 0; index--) {
    if (segments[index].toLowerCase() === "providers") {
      return {
        parentScope: `/${segments.slice(0, index).join("/")}`,
        routingSegments: segments.slice(index + 1),
      };
    }
  }
  return undefined;
}

const managementGroupPrefix = /^\/providers\/Microsoft\.Management\/managementGroups\/\{\w+\}$/i;
const subscriptionPrefix = /^\/subscriptions\/\{\w+\}$/i;
const resourceGroupPrefix = /^\/subscriptions\/\{\w+\}\/resourceGroups\/\{\w+\}$/i;

/**
 * Determine the Bicep scope of an ARM path from the portion that precedes its final `/providers/` segment.
 * Mirrors autorest.bicep: a parent resource gives Extension, and an arbitrary `{scope}` parameter gives All.
 */
export function getScopeFromPath(path: string): ScopeType {
  const parsed = parseProviderPath(path);
  if (!parsed) {
    return All;
  }

  const parentScope = parsed.parentScope;
  if (parentScope === "/") {
    return ScopeType.Tenant;
  }
  if (managementGroupPrefix.test(parentScope)) {
    return ScopeType.ManagementGroup;
  }
  if (resourceGroupPrefix.test(parentScope)) {
    return ScopeType.ResourceGroup;
  }
  if (subscriptionPrefix.test(parentScope)) {
    return ScopeType.Subscription;
  }
  if (/\/providers\//i.test(`${parentScope}/`)) {
    return ScopeType.Extension;
  }
  return All;
}

export function getTypeSegmentsFromPath(path: string): string[] | undefined {
  const parsed = parseProviderPath(path);
  if (!parsed || parsed.routingSegments.length < 3) {
    return undefined;
  }

  const typeSegments = parsed.routingSegments.slice(1).filter((_, index) => index % 2 === 0);
  return typeSegments.length > 0 ? typeSegments : undefined;
}

/** Force a lower-case `list` prefix on function names, as autorest.bicep does. */
export function normalizeListActionName(actionName: string): string {
  return actionName.toLowerCase().startsWith("list") ? `list${actionName.substring(4)}` : actionName;
}

const allowedRequiredParameters: Record<string, Set<string>> = {
  header: new Set(["content-type", "accept", "if-match", "if-none-match"]),
  query: new Set(["api-version"]),
};

/**
 * Required header, query or cookie parameters that Bicep cannot supply.
 * autorest.bicep skips any operation that has one, apart from the ARM RPC contract parameters.
 */
export function getUnsupportedRequiredParameters(operation: HttpOperation): string[] {
  const unsupported: string[] = [];
  for (const parameter of operation.parameters.parameters) {
    if (parameter.type === "path" || parameter.param.optional || parameter.param.defaultValue !== undefined) {
      continue;
    }
    if (allowedRequiredParameters[parameter.type]?.has(parameter.name.toLowerCase())) {
      continue;
    }
    unsupported.push(`${parameter.type} parameter "${parameter.name}"`);
  }
  return unsupported;
}

/**
 * Expand parameterized type segments into concrete values.
 *
 * When a segment is a path parameter reference like "{recordType}", this finds the
 * corresponding enum (or union of string literals) on the given operations and expands it
 * into separate segment arrays.
 */
export function expandParameterizedSegments(typeSegments: string[], operations: Pick<HttpOperation, "parameters">[]): string[][] {
  let expandedSegments: string[][] = [[]];

  for (const segment of typeSegments) {
    const values = isPathParameter(segment) ? (resolvePathParameterEnum(segment.slice(1, -1), operations) ?? [segment]) : [segment];
    expandedSegments = expandedSegments.flatMap((prefix) => values.map((value) => [...prefix, value]));
  }

  return expandedSegments;
}

function resolvePathParameterEnum(parameterName: string, operations: Pick<HttpOperation, "parameters">[]): string[] | undefined {
  for (const operation of operations) {
    for (const parameter of operation.parameters.parameters) {
      if (parameter.name === parameterName || parameter.param.name === parameterName) {
        return extractEnumValues(parameter.param.type);
      }
    }
  }
  return undefined;
}

/**
 * Extract string values from an Enum or Union type.
 */
export function extractEnumValues(type: Type): string[] | undefined {
  if (type.kind === "Enum") {
    const enumType = type as Enum;
    const values: string[] = [];
    for (const member of enumType.members.values()) {
      const value = typeof member.value === "string" ? member.value : member.name;
      values.push(value);
    }
    return values.length > 0 ? values : undefined;
  }

  if (type.kind === "Union") {
    const values: string[] = [];
    for (const variant of type.variants.values()) {
      if (variant.type.kind === "String") {
        values.push(variant.type.value);
      } else if (variant.type.kind === "EnumMember") {
        const value = typeof variant.type.value === "string" ? variant.type.value : variant.type.name;
        values.push(value);
      }
    }
    return values.length > 0 ? values : undefined;
  }

  return undefined;
}

/** The single value of a string literal or single-member enum, mirroring an autorest ConstantSchema. */
export function getConstantValue(type: Type): string | undefined {
  if (type.kind === "String") {
    return type.value;
  }
  if (type.kind === "EnumMember") {
    return typeof type.value === "string" ? type.value : type.name;
  }
  if (type.kind === "Enum" && type.members.size === 1) {
    return extractEnumValues(type)?.[0];
  }
  if (type.kind === "Union" && type.variants.size === 1) {
    const values = extractEnumValues(type);
    return values?.length === 1 ? values[0] : undefined;
  }
  return undefined;
}

/** Minimal glob matching for resource type patterns: `*` matches any run of characters. Case-insensitive. */
export function matchesTypePattern(type: string, pattern: string): boolean {
  const regex = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\/]/g, "\\$&")).join(".*")}$`, "i");
  return regex.test(type);
}

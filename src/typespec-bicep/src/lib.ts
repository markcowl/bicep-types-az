// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { createTypeSpecLibrary, JSONSchemaType, paramMessage } from "@typespec/compiler";

export interface BicepEmitterOptions {
  /** Resource type patterns (`*` wildcards) to emit even when the filter rules would drop them. */
  include?: string[];
  /** Resource type patterns (`*` wildcards) to drop. Takes precedence over `include`. */
  exclude?: string[];
  /** `known-issues` (default) enables the route-based fallbacks for tracked library and spec issues; `none` disables them. */
  fallbacks?: "known-issues" | "none";
  /** Resource type patterns whose `name` constraints (pattern and length) are dropped, for parity with less constrained swagger. */
  "relax-name-constraints"?: string[];
  /** Provider namespace casing overrides, keyed case-insensitively by namespace. */
  "namespace-casing"?: Record<string, string>;
  /** Also write `plan.json` per provider version: every kept resource and function with its source, and every dropped item with the reason. */
  "emit-plan"?: boolean;
}

const BicepEmitterOptionsSchema: JSONSchemaType<BicepEmitterOptions> = {
  type: "object",
  additionalProperties: false,
  properties: {
    include: { type: "array", items: { type: "string" }, nullable: true },
    exclude: { type: "array", items: { type: "string" }, nullable: true },
    fallbacks: { type: "string", enum: ["known-issues", "none"], nullable: true },
    "relax-name-constraints": { type: "array", items: { type: "string" }, nullable: true },
    "namespace-casing": { type: "object", additionalProperties: { type: "string" }, required: [], nullable: true },
    "emit-plan": { type: "boolean", nullable: true },
  },
  required: [],
};

const libDef = {
  name: "@azure-tools/typespec-bicep",
  diagnostics: {
    "no-arm-resources": {
      severity: "warning",
      messages: {
        default: "No ARM resource types were found in the TypeSpec program. Ensure you are using @azure-tools/typespec-azure-resource-manager decorators.",
      },
    },
    "missing-api-version": {
      severity: "warning",
      messages: {
        default: paramMessage`Skipping ARM resource '${"resource"}': could not determine its API version. Ensure the resource's namespace declares a 'Versions' enum.`,
      },
    },
    "resource-filtered": {
      severity: "warning",
      messages: {
        default: paramMessage`Not emitting '${"type"}' at '${"path"}': ${"reason"}`,
      },
    },
    "operation-skipped": {
      severity: "warning",
      messages: {
        default: paramMessage`Skipping ${"verb"} '${"path"}': required ${"parameters"} cannot be supplied by Bicep.`,
      },
    },
    "unmapped-path": {
      severity: "warning",
      messages: {
        default: paramMessage`Skipping ${"verb"} '${"path"}': ${"reason"}`,
      },
    },
    "fallback-used": {
      severity: "warning",
      messages: {
        default: paramMessage`${"fallback"} (${"issue"}): ${"detail"}`,
      },
    },
    "emitter-warning": {
      severity: "warning",
      messages: {
        default: paramMessage`${"message"}`,
      },
    },
  },
  emitter: {
    options: BicepEmitterOptionsSchema,
  },
} as const;

export const $lib = createTypeSpecLibrary(libDef);

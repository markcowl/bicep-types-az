// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { describe, expect, it } from "vitest";
import { All, ScopeType } from "@azure/bicep-types";
import type { Enum, Model, Type } from "@typespec/compiler";
import type { HttpOperation } from "@typespec/http";
import {
  expandParameterizedSegments,
  extractEnumValues,
  getConstantValue,
  getFullyQualifiedType,
  getScopeFromPath,
  getTypeSegmentsFromPath,
  getUnsupportedRequiredParameters,
  isResourceInstancePath,
  matchesTypePattern,
  normalizeListActionName,
  normalizePath,
} from "../../src/resource-helpers.js";
import { collapseDefinitions, ResourceDefinition } from "../../src/resources.js";

function createEnumType(members: Array<{ name: string; value?: string }>): Type {
  return {
    kind: "Enum",
    members: new Map(members.map((member) => [member.name, member])),
  } as unknown as Enum;
}

function createUnionType(variants: Type[]): Type {
  return {
    kind: "Union",
    variants: new Map(variants.map((type, index) => [String(index), { type }])),
  } as unknown as Type;
}

function createStringType(value: string): Type {
  return { kind: "String", value } as unknown as Type;
}

function createEnumMemberType(name: string, value?: string): Type {
  return { kind: "EnumMember", name, value } as unknown as Type;
}

interface TestParameter {
  type: "path" | "query" | "header" | "cookie";
  name: string;
  paramType?: Type;
  optional?: boolean;
  defaultValue?: unknown;
}

function createOperation(parameters: TestParameter[]): HttpOperation {
  return {
    parameters: {
      parameters: parameters.map((parameter) => ({
        type: parameter.type,
        name: parameter.name,
        param: { name: parameter.name, type: parameter.paramType ?? createStringType(""), optional: parameter.optional ?? false, defaultValue: parameter.defaultValue },
      })),
    },
  } as unknown as HttpOperation;
}

describe("extractEnumValues", () => {
  it("extracts explicit and implicit enum values", () => {
    expect(
      extractEnumValues(
        createEnumType([
          { name: "Primary", value: "primary-value" },
          { name: "Secondary" },
        ]),
      ),
    ).toEqual(["primary-value", "Secondary"]);
  });

  it("extracts string and enum-member union values", () => {
    expect(
      extractEnumValues(
        createUnionType([createStringType("literal"), createEnumMemberType("Named", "named-value")]),
      ),
    ).toEqual(["literal", "named-value"]);
  });

  it("ignores unsupported union variants and returns undefined when none are supported", () => {
    expect(extractEnumValues(createUnionType([{ kind: "Number" } as unknown as Type]))).toBeUndefined();
    expect(extractEnumValues({ kind: "String" } as unknown as Type)).toBeUndefined();
  });
});

describe("getConstantValue", () => {
  it.each<[string, Type, string | undefined]>([
    ["a string literal", createStringType("default"), "default"],
    ["a single-member enum", createEnumType([{ name: "Current", value: "current" }]), "current"],
    ["a single-literal union", createUnionType([createStringType("default")]), "default"],
    ["a multi-member enum", createEnumType([{ name: "A" }, { name: "B" }]), undefined],
    ["a string", { kind: "Scalar", name: "string" } as unknown as Type, undefined],
  ])("returns the constant value of %s", (_, type, expected) => {
    expect(getConstantValue(type)).toBe(expected);
  });
});

describe("expandParameterizedSegments", () => {
  it("expands enum path parameters", () => {
    const operation = createOperation([{ type: "path", name: "recordType", paramType: createEnumType([{ name: "A", value: "A" }, { name: "AAAA", value: "AAAA" }]) }]);

    expect(expandParameterizedSegments(["dnsZones", "{recordType}"], [operation])).toEqual([
      ["dnsZones", "A"],
      ["dnsZones", "AAAA"],
    ]);
  });

  it("expands multiple parameters as a cartesian product", () => {
    const operation = createOperation([
      { type: "path", name: "recordType", paramType: createUnionType([createStringType("A"), createStringType("AAAA")]) },
      { type: "path", name: "recordClass", paramType: createEnumType([{ name: "Internet", value: "IN" }, { name: "Chaos", value: "CH" }]) },
    ]);

    expect(expandParameterizedSegments(["dnsZones", "{recordType}", "{recordClass}"], [operation])).toEqual([
      ["dnsZones", "A", "IN"],
      ["dnsZones", "A", "CH"],
      ["dnsZones", "AAAA", "IN"],
      ["dnsZones", "AAAA", "CH"],
    ]);
  });

  it("preserves unresolved parameters and non-parameter segments", () => {
    const operation = createOperation([{ type: "path", name: "recordType" }]);

    expect(expandParameterizedSegments(["dnsZones", "{recordType}"], [operation])).toEqual([["dnsZones", "{recordType}"]]);
    expect(expandParameterizedSegments(["dnsZones"], [operation])).toEqual([["dnsZones"]]);
  });
});

describe("getScopeFromPath", () => {
  it.each([
    ["/providers/Microsoft.Management/managementGroups/{managementGroupId}/providers/Microsoft.Authorization/roleDefinitions/{roleDefinitionId}", ScopeType.ManagementGroup],
    ["/subscriptions/{subscriptionId}/resourceGroups/{resourceGroupName}/providers/Microsoft.Storage/storageAccounts/{accountName}", ScopeType.ResourceGroup],
    ["/subscriptions/{subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/{roleDefinitionId}", ScopeType.Subscription],
    ["/providers/Microsoft.Authorization/roleDefinitions/{roleDefinitionId}", ScopeType.Tenant],
    [
      "/subscriptions/{subscriptionId}/resourceGroups/{rg}/providers/Microsoft.Compute/virtualMachines/{vmName}/providers/Microsoft.Insights/diagnosticSettings/{name}",
      ScopeType.Extension,
    ],
    ["{scope}/providers/Microsoft.Authorization/roleAssignments/{roleAssignmentId}", All],
    ["/{resourceUri}/providers/Microsoft.Authorization/roleAssignments/{roleAssignmentId}", All],
    ["/unexpected/path", All],
  ])("returns the autorest.bicep scope for %s", (path, expectedScope) => {
    expect(getScopeFromPath(path)).toBe(expectedScope);
  });
});

describe("resource path helpers", () => {
  it.each([
    ["/subscriptions/{subscriptionId}/providers/Microsoft.Network/virtualNetworks/{virtualNetworkName}", true],
    ["/subscriptions/{subscriptionId}/providers/Microsoft.Network/virtualNetworks", false],
    ["/subscriptions/{subscriptionId}/providers/Microsoft.Network/virtualNetworks/{virtualNetworkName}/subnets/{subnetName}", true],
  ])("identifies resource instance paths: %s", (path, expected) => {
    expect(isResourceInstancePath(path)).toBe(expected);
  });

  it.each([
    ["/subscriptions/{subscriptionId}/providers/Microsoft.Network/virtualNetworks/{virtualNetworkName}", ["virtualNetworks"]],
    ["/subscriptions/{subscriptionId}/resourceGroups/{resourceGroupName}/providers/Microsoft.Network/virtualNetworks/{virtualNetworkName}/subnets/{subnetName}", ["virtualNetworks", "subnets"]],
    ["/subscriptions/{subscriptionId}", undefined],
    ["/invalid/path", undefined],
  ])("extracts type segments from %s", (path, expectedSegments) => {
    expect(getTypeSegmentsFromPath(path)).toEqual(expectedSegments);
  });

  it("compares paths ignoring case and parameter names", () => {
    expect(normalizePath("/Subscriptions/{subscriptionId}/providers/Test.Rp/widgets/{widgetName}")).toBe(
      normalizePath("/subscriptions/{sub}/providers/test.rp/Widgets/{name}"),
    );
  });

  it.each([
    ["ListKeys", "listKeys"],
    ["LISTsecrets", "listsecrets"],
    ["regenerateKey", "regenerateKey"],
  ])("normalizes the list prefix of %s", (name, expected) => {
    expect(normalizeListActionName(name)).toBe(expected);
  });

  it.each([
    ["Microsoft.Network/dnsZones", "microsoft.network/*", true],
    ["Microsoft.Network/dnsZones/A", "Microsoft.Network/dnsZones/*", true],
    ["Microsoft.Network/dnsZones", "Microsoft.Network/dnsZones/*", false],
  ])("matches %s against %s", (type, pattern, expected) => {
    expect(matchesTypePattern(type, pattern)).toBe(expected);
  });
});

describe("getUnsupportedRequiredParameters", () => {
  it("allows the ARM contract parameters, optional parameters and parameters with defaults", () => {
    const operation = createOperation([
      { type: "path", name: "subscriptionId" },
      { type: "query", name: "api-version" },
      { type: "header", name: "Content-Type" },
      { type: "header", name: "If-Match" },
      { type: "query", name: "$filter", optional: true },
      { type: "query", name: "mode", defaultValue: {} },
    ]);
    expect(getUnsupportedRequiredParameters(operation)).toEqual([]);
  });

  it("reports required query and header parameters Bicep cannot supply", () => {
    const operation = createOperation([
      { type: "query", name: "api-version" },
      { type: "query", name: "region" },
      { type: "header", name: "x-ms-client-tenant-id" },
    ]);
    expect(getUnsupportedRequiredParameters(operation)).toEqual(['query parameter "region"', 'header parameter "x-ms-client-tenant-id"']);
  });
});

describe("resource descriptor helpers", () => {
  it("builds a fully qualified resource type", () => {
    expect(getFullyQualifiedType({ namespace: "Microsoft.Network", typeSegments: ["virtualNetworks", "subnets"] })).toBe("Microsoft.Network/virtualNetworks/subnets");
    expect(getFullyQualifiedType({ namespace: "Microsoft.Network", typeSegments: [] })).toBe("Microsoft.Network");
  });
});

describe("collapseDefinitions", () => {
  const putModel = { kind: "Model", name: "Put" } as unknown as Model;
  const otherModel = { kind: "Model", name: "Other" } as unknown as Model;

  function definition(path: string, scope: ScopeType, constantName?: string, model: Model = putModel): ResourceDefinition {
    return {
      descriptor: { namespace: "Test.Rp", typeSegments: ["widgets"], apiVersion: "2024-01-01", readableScopes: scope, writableScopes: scope, constantName },
      putModel: model,
      getModel: model,
      path,
      source: "resolved",
    };
  }

  it("merges the scopes of one resource exposed at several scopes", () => {
    const collapsed = collapseDefinitions([
      definition("/subscriptions/{s}/providers/Test.Rp/widgets/{name}", ScopeType.Subscription),
      definition("/subscriptions/{s}/resourceGroups/{rg}/providers/Test.Rp/widgets/{name}", ScopeType.ResourceGroup),
    ]);
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0].descriptor.readableScopes).toBe(ScopeType.Subscription | ScopeType.ResourceGroup);
  });

  it("folds constant-name variants with the same bodies into the parameterized definition", () => {
    const collapsed = collapseDefinitions([
      definition("/subscriptions/{s}/providers/Test.Rp/widgets/{name}", ScopeType.Subscription),
      definition("/subscriptions/{s}/providers/Test.Rp/widgets/default", ScopeType.Subscription, "default"),
    ]);
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0].descriptor.constantName).toBeUndefined();
  });

  it("keeps constant-name variants with different bodies separate", () => {
    const collapsed = collapseDefinitions([
      definition("/subscriptions/{s}/providers/Test.Rp/widgets/first", ScopeType.Subscription, "first"),
      definition("/subscriptions/{s}/providers/Test.Rp/widgets/second", ScopeType.Subscription, "second", otherModel),
    ]);
    expect(collapsed.map((item) => item.descriptor.constantName)).toEqual(["first", "second"]);
  });
});

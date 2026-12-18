// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import path from "path";
import { tmpdir } from "os";
import { mkdtemp, readFile, readdir, rm } from "fs/promises";
import { describe, it, expect } from "vitest";
import { ObjectTypePropertyFlags, readTypesJson, TypeBaseKind, TypeReference } from "@azure/bicep-types";
import { defaultLogger, isBaselineRecordEnabled, runTypeSpecEmitter, compareDirectories } from "./utils";

const outputBaseDir = path.resolve(`${__dirname}/generated`);

// Add any new spec paths under ./specs to this list
const specs = ["basic", "firewalls", "edge-cases", "separate-bodies", "resolve-mapping"];

describe("API versioning", () => {
  it("emits separate schemas for every version, applying versioned models and operations", async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), "typespec-bicep-versioning-"));
    try {
      await runTypeSpecEmitter(defaultLogger, path.join(__dirname, "specs/versioning/main.tsp"), outputDir);
      const providerDir = path.join(outputDir, "test.versioning");
      expect((await readdir(providerDir)).sort()).toEqual(["2026-04-01-preview", "2026-09-01-preview"]);

      for (const [version, isCurrent] of [["2026-04-01-preview", false], ["2026-09-01-preview", true]] as const) {
        const types = readTypesJson(await readFile(path.join(providerDir, version, "types.json"), "utf8"));
        const resource = types.find((type) => type.type === TypeBaseKind.ResourceType && type.name === `Test.Versioning/accounts@${version}`);
        if (!resource || resource.type !== TypeBaseKind.ResourceType) {
          throw new Error(`Missing account resource for ${version}`);
        }
        expect(resource.readableScopes).toBe(8);
        expect(resource.writableScopes).toBe(isCurrent ? 8 : 0);

        const markdown = await readFile(path.join(providerDir, version, "types.md"), "utf8");
        expect(markdown).toContain(`Test.Versioning/accounts@${version}`);
        expect(markdown).toContain(`Test.Versioning/${isCurrent ? "newAccounts" : "oldAccounts"}@${version}`);
        expect(markdown).not.toContain(`Test.Versioning/${isCurrent ? "oldAccounts" : "newAccounts"}@${version}`);
        expect(markdown).toContain(`**${isCurrent ? "newProperty" : "oldProperty"}**: string`);
        expect(markdown).not.toContain(`**${isCurrent ? "oldProperty" : "newProperty"}**`);
        expect(markdown).toContain(`**${isCurrent ? "newName" : "oldName"}**: string`);
        expect(markdown).not.toContain(`**${isCurrent ? "oldName" : "newName"}**`);
        expect(markdown).toContain(`**changedType**: ${isCurrent ? "int" : "string"}`);
        expect(markdown).toContain(`**optionalNow**: string${isCurrent ? "\n" : " (Required)"}`);
        expect(markdown).toContain(isCurrent ? "listKeys" : "listOldKeys");
        expect(markdown).not.toContain(isCurrent ? "listOldKeys" : "listKeys");
        expect(markdown).toContain(`**${isCurrent ? "newKey" : "oldKey"}**: string`);
        expect(markdown).not.toContain(`**${isCurrent ? "oldKey" : "newKey"}**`);
        expect(markdown.includes("checkNameAvailability")).toBe(isCurrent);
      }
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  });
});

describe("integration tests (bicep types)", () => {
  for (const spec of specs) {
    it(spec, async () => {
      const tspMainFile = path.join(__dirname, `specs/${spec}/main.tsp`);
      const outputDir = `${outputBaseDir}/bicep/${spec}`;

      if (isBaselineRecordEnabled()) {
        await rm(outputDir, { recursive: true, force: true });
        await runTypeSpecEmitter(defaultLogger, tspMainFile, outputDir);
      } else {
        const stagingOutputDir = await mkdtemp(path.join(tmpdir(), `typespec-bicep-${spec}-`));

        try {
          await runTypeSpecEmitter(defaultLogger, tspMainFile, stagingOutputDir);

          const compareResult = await compareDirectories(stagingOutputDir, outputDir);

          // Assert that the generated files match the baseline files which have been checked in.
          // Set BASELINE_RECORD=true to run the tests in record mode and overwrite baselines.
          if (compareResult.differences > 0) {
            console.error("Differences found:");
            for (const detail of compareResult.details) {
              console.error(`  ${detail}`);
            }
          }
          expect(compareResult.differences).toBe(0);
        } finally {
          await rm(stagingOutputDir, { recursive: true, force: true });
        }
      }
    });
  }
});

describe("separate request and response models", () => {
  it("uses PUT requiredness and visibility while preserving response-only properties", async () => {
    const types = readTypesJson(await readFile(path.join(outputBaseDir, "bicep/separate-bodies/test.separatebodies/2024-01-01/types.json"), "utf8"));
    const resource = types.find((type) => type.type === TypeBaseKind.ResourceType);
    if (!resource || resource.type !== TypeBaseKind.ResourceType) {
      throw new Error("Expected an account resource");
    }

    function getObject(reference: TypeReference) {
      const type = types[reference.index];
      if (type.type !== TypeBaseKind.ObjectType) {
        throw new Error(`Expected an object at index ${reference.index}`);
      }
      return type;
    }

    const body = getObject(resource.body);
    expect(body.properties.properties.flags).toBe(ObjectTypePropertyFlags.Required);
    expect(body.properties.properties.description).toBe("Required account settings.");
    expect(body.properties.systemData.flags).toBe(ObjectTypePropertyFlags.ReadOnly);

    const properties = getObject(body.properties.properties.type).properties;
    expect(types[properties.locations.type.index]).toMatchObject({ minLength: 1, maxLength: 3 });
    expect(properties.databaseAccountOfferType.flags).toBe(ObjectTypePropertyFlags.Required);
    expect(properties.locations.flags).toBe(ObjectTypePropertyFlags.Required);
    expect(properties.status.flags).toBe(ObjectTypePropertyFlags.ReadOnly);
    expect(properties.password.flags).toBe(ObjectTypePropertyFlags.Required | ObjectTypePropertyFlags.WriteOnly);
    expect(types[properties.password.type.index]).toMatchObject({ type: TypeBaseKind.StringType, sensitive: true });

    const locations = types[properties.locations.type.index];
    if (locations.type !== TypeBaseKind.ArrayType) {
      throw new Error("Expected an array of locations");
    }
    const location = getObject(locations.itemType).properties;
    expect(location.locationName.flags).toBe(ObjectTypePropertyFlags.Required);
    expect(location.failoverPriority.flags).toBe(ObjectTypePropertyFlags.Required);
    expect(types[location.failoverPriority.type.index]).toMatchObject({ type: TypeBaseKind.IntegerType, minValue: 0 });
    expect(location.isZoneRedundant.flags).toBe(ObjectTypePropertyFlags.None);
    expect(location.endpoint.flags).toBe(ObjectTypePropertyFlags.ReadOnly);

    const nested = getObject(properties.nested.type);
    expect(nested.properties.value.flags).toBe(ObjectTypePropertyFlags.Required);
    expect(types[nested.properties.value.type.index]).toMatchObject({ type: TypeBaseKind.StringType, maxLength: 30 });
    expect(nested.properties.result.flags).toBe(ObjectTypePropertyFlags.ReadOnly);
    expect(nested.properties.next.type).toEqual(properties.nested.type);
    expect(getObject(properties.entries.type).additionalProperties).toEqual(properties.nested.type);
    const otherNested = getObject(properties.otherNested.type);
    expect(otherNested.properties.otherResult.flags).toBe(ObjectTypePropertyFlags.ReadOnly);
    expect(otherNested.properties.result).toBeUndefined();
    expect(nested.properties.otherResult).toBeUndefined();

    const polymorphic = types[properties.polymorphic.type.index];
    if (polymorphic.type !== TypeBaseKind.DiscriminatedObjectType) {
      throw new Error("Expected a discriminated object");
    }
    const variant = getObject(polymorphic.elements.shared).properties;
    expect(variant.value.flags).toBe(ObjectTypePropertyFlags.Required);
    expect(variant.result.flags).toBe(ObjectTypePropertyFlags.ReadOnly);
    expect(polymorphic.elements["response-only"]).toBeDefined();

    const registered = types.find((type) => type.type === TypeBaseKind.ResourceType && type.name.includes("/registeredAccounts@"));
    if (!registered || registered.type !== TypeBaseKind.ResourceType) {
      throw new Error("Expected a registered account resource");
    }
    expect(getObject(registered.body).properties.properties).toEqual(body.properties.properties);

    const shared = getObject(properties.shared.type).properties;
    expect(shared.value.flags).toBe(ObjectTypePropertyFlags.None);
    expect(shared.status.flags).toBe(ObjectTypePropertyFlags.ReadOnly);
  });
});

describe("scope validation tests", () => {
  it("should generate modern scope properties (readableScopes/writableScopes)", async () => {
    // Find the generated types.json for Test.Rp1
    const typesJsonPath = path.join(outputBaseDir, "bicep/basic/test.rp1/2021-10-31/types.json");

    const typesContent = await readFile(typesJsonPath, "utf8");

    const typesData = JSON.parse(typesContent);
    const resourceTypes = typesData.filter(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (item: any) => item.$type === "ResourceType",
    );

    expect(resourceTypes.length).toBeGreaterThan(0);

    for (const resourceType of resourceTypes) {
      // Verify modern scope properties exist
      expect(resourceType).toHaveProperty("readableScopes");
      expect(resourceType).toHaveProperty("writableScopes");

      // Verify legacy properties are not present
      expect(resourceType).not.toHaveProperty("scopeType");
      expect(resourceType).not.toHaveProperty("readOnlyScopes");
      expect(resourceType).not.toHaveProperty("flags");

      // Verify scope values are numeric (ScopeType enum values)
      expect(typeof resourceType.readableScopes).toBe("number");
      expect(typeof resourceType.writableScopes).toBe("number");

      // Verify scope values are valid (not negative)
      expect(resourceType.readableScopes).toBeGreaterThanOrEqual(0);
      expect(resourceType.writableScopes).toBeGreaterThanOrEqual(0);
    }
  });

  it("should handle specific scope scenarios correctly", async () => {
    const typesJsonPath = path.join(outputBaseDir, "bicep/basic/test.rp1/2021-10-31/types.json");

    const typesContent = await readFile(typesJsonPath, "utf8");

    const typesData = JSON.parse(typesContent);
    const resourceTypes = typesData.filter(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (item: any) => item.$type === "ResourceType",
    );

    // GET + PUT (Read Write) Resource at ResourceGroup scope
    const testType1 = resourceTypes.find(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (rt: any) => rt.name === "Test.Rp1/testType1@2021-10-31",
    );
    expect(testType1).toBeDefined();
    expect(testType1.readableScopes).toBe(8); // ScopeType.ResourceGroup
    expect(testType1.writableScopes).toBe(8); // ScopeType.ResourceGroup

    // GET Only (Read Only) Resource
    const readOnlyType = resourceTypes.find(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (rt: any) => rt.name === "Test.Rp1/readOnlyTestType@2021-10-31",
    );
    expect(readOnlyType).toBeDefined();
    expect(readOnlyType.readableScopes).toBe(8); // ScopeType.ResourceGroup
    expect(readOnlyType.writableScopes).toBe(0); // ScopeType.None

    // PUT Only (Write Only) Resource
    const writeOnlyType = resourceTypes.find(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (rt: any) => rt.name === "Test.Rp1/writeOnlyTestType@2021-10-31",
    );
    expect(writeOnlyType).toBeDefined();
    expect(writeOnlyType.readableScopes).toBe(0); // ScopeType.None
    expect(writeOnlyType.writableScopes).toBe(8); // ScopeType.ResourceGroup

    // Tenant Scope Resource
    const tenantScopeType = resourceTypes.find(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (rt: any) => rt.name === "Test.Rp1/tenantScopeType@2021-10-31",
    );
    expect(tenantScopeType).toBeDefined();
    expect(tenantScopeType.readableScopes).toBe(1); // ScopeType.Tenant
    expect(tenantScopeType.writableScopes).toBe(1); // ScopeType.Tenant

    // Subscription Scope Resource
    const subscriptionScopeType = resourceTypes.find(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (rt: any) => rt.name === "Test.Rp1/subscriptionScopeType@2021-10-31",
    );
    expect(subscriptionScopeType).toBeDefined();
    expect(subscriptionScopeType.readableScopes).toBe(4); // ScopeType.Subscription
    expect(subscriptionScopeType.writableScopes).toBe(4); // ScopeType.Subscription
  });

  it("should validate types.md contains modern scope documentation", async () => {
    const typesMdPath = path.join(outputBaseDir, "bicep/basic/test.rp1/2021-10-31/types.md");

    const typesContent = await readFile(typesMdPath, "utf8");

    // Verify modern scope format is used
    expect(typesContent).toMatch(/\* \*\*Readable Scope\(s\)\*\*:/);
    expect(typesContent).toMatch(/\* \*\*Writable Scope\(s\)\*\*:/);

    // Verify legacy scope format is not used
    expect(typesContent).not.toMatch(/\* \*\*Valid Scope\(s\)\*\*:/);
  });
});

describe("output structure tests", () => {
  it("should generate expected basic output files", async () => {
    const baseDir = path.join(outputBaseDir, "bicep/basic/test.rp1/2021-10-31");

    // types.json should exist and be valid JSON
    const typesJson = await readFile(path.join(baseDir, "types.json"), "utf-8");
    const parsed = JSON.parse(typesJson);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBeGreaterThan(0);

    // types.md should exist and have content
    const typesMd = await readFile(path.join(baseDir, "types.md"), "utf-8");
    expect(typesMd.length).toBeGreaterThan(0);
    expect(typesMd).toContain("Test.Rp1");
  });

  it("should generate expected firewalls output files", async () => {
    const baseDir = path.join(outputBaseDir, "bicep/firewalls/microsoft.network/2021-08-01");

    // types.json should exist and be valid JSON
    const typesJson = await readFile(path.join(baseDir, "types.json"), "utf-8");
    const parsed = JSON.parse(typesJson);
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed.length).toBeGreaterThan(0);

    // types.md should exist and have content
    const typesMd = await readFile(path.join(baseDir, "types.md"), "utf-8");
    expect(typesMd.length).toBeGreaterThan(0);
    expect(typesMd).toContain("Microsoft.Network");

    // Should have firewall and firewall policy resource types
    const resourceTypes = parsed.filter(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (item: any) => item.$type === "ResourceType",
    );
    expect(resourceTypes.length).toBeGreaterThanOrEqual(2);
  });

  it("should preserve TypeSpec metadata and custom resource routes", async () => {
    const typesMdPath = path.join(outputBaseDir, "bicep/edge-cases/test.edgecases/2024-01-01/types.md");
    const typesMd = await readFile(typesMdPath, "utf-8");

    expect(typesMd).toContain("## Resource Test.EdgeCases/parents/customRouteResources@2024-01-01");
    expect(typesMd).toContain("## Resource Test.EdgeCases/alternateParents/customRouteResources@2024-01-01");
    const allScopes = "Tenant, ManagementGroup, Subscription, ResourceGroup, Extension";
    expect(typesMd).toContain(
      `## Resource Test.EdgeCases/extensionTestResources@2024-01-01\n* **Readable Scope(s)**: ${allScopes}\n* **Writable Scope(s)**: ${allScopes}`,
    );
    expect(typesMd).toContain("**kind**: 'first-value' (Required)");
    expect(typesMd).toContain("**kind**: 'second-value' (Required)");
    expect(typesMd).toContain("**password**: string {sensitive}");
    expect(typesMd).toContain("**firstValue**: string");
    expect(typesMd).toContain("**secondValue**: string");
    expect(typesMd).toContain("## Shared");
    expect(typesMd).toContain("## Test.EdgeCases.SecondModels.Shared");
    expect(typesMd).toContain("**numericKind**: int");
    expect(typesMd).toContain('A description containing an escaped "quoted value".');
    expect(typesMd).not.toContain('\\"quoted value\\"');
  });
});

describe("resolveArmResources mapping and filter rules", () => {
  const mainFile = path.join(__dirname, "specs/resolve-mapping/main.tsp");

  async function emit(options: Record<string, unknown>) {
    const outputDir = await mkdtemp(path.join(tmpdir(), "typespec-bicep-mapping-"));
    const program = await runTypeSpecEmitter(defaultLogger, mainFile, outputDir, { "emit-plan": true, ...options });
    const folder = path.join(outputDir, "test.mapping/2025-01-01");
    const types = readTypesJson(await readFile(path.join(folder, "types.json"), "utf8"));
    type PlanEntry = { kind: string; type: string; name?: string; reason?: string; source?: string };
    const plan = JSON.parse(await readFile(path.join(folder, "plan.json"), "utf8")) as { entries: PlanEntry[] };
    await rm(outputDir, { recursive: true, force: true });
    const resources = new Map(
      types.flatMap((type) => (type.type === TypeBaseKind.ResourceType ? [[type.name, type] as const] : [])),
    );
    const functions = types.flatMap((type) => (type.type === TypeBaseKind.ResourceFunctionType ? [`${type.resourceType}:${type.name}`] : []));
    return { program, resources, functions, plan };
  }

  it("maps resources, scopes, names and functions as autorest.bicep would", async () => {
    const { resources, functions, plan } = await emit({});

    expect([...resources.keys()].sort()).toEqual([
      "Test.Mapping/gateways@2025-01-01",
      "Test.Mapping/widgets/policies@2025-01-01",
      "Test.Mapping/widgets/settings@2025-01-01",
      "Test.Mapping/widgets/usages@2025-01-01",
      "Test.Mapping/widgets@2025-01-01",
    ]);
    expect(resources.get("Test.Mapping/widgets/usages@2025-01-01")).toMatchObject({ readableScopes: 8, writableScopes: 0 });
    expect(resources.get("Test.Mapping/gateways@2025-01-01")).toMatchObject({ readableScopes: 8, writableScopes: 0 });
    expect(resources.get("Test.Mapping/widgets/policies@2025-01-01")).toMatchObject({ readableScopes: 0, writableScopes: 8 });
    expect(plan.entries.find((entry) => entry.type === "Test.Mapping/widgets/settings")?.name).toBe("default");

    expect(functions.sort()).toEqual([
      "Test.Mapping/widgets/gadgets:reset",
      "Test.Mapping/widgets:addItems",
      "Test.Mapping/widgets:listSecrets",
      "Test.Mapping/widgets:refresh",
      "Test.Mapping/widgets:start",
      "Test.Mapping:checkNameAvailability",
    ]);

    expect(plan.entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "dropped-resource", type: "Test.Mapping/widgets/snapshots", reason: "it has only a DELETE (no PUT or GET)" }),
        expect.objectContaining({ kind: "dropped-operation", type: "PUT", reason: 'required header parameter "x-ms-client-region"' }),
        expect.objectContaining({ kind: "dropped-operation", type: "POST", reason: 'required query parameter "region"' }),
        expect.objectContaining({ kind: "function", name: "reset", source: "function-owner" }),
      ]),
    );
  });

  it("drops fallback output and reports no fallback diagnostics with fallbacks: none", async () => {
    const { program, functions, plan } = await emit({ fallbacks: "none" });

    expect(functions).not.toContain("Test.Mapping/widgets/gadgets:reset");
    expect(program.diagnostics.some((diagnostic) => diagnostic.code === "@azure-tools/typespec-bicep/fallback-used")).toBe(false);
    const reason = "the action path's parent is not the instance path of a resolved resource";
    expect(plan.entries).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "dropped-operation", type: "POST", reason })]));
  });

  it("applies the include, exclude and relax-name-constraints options", async () => {
    const namePattern = async (options: Record<string, unknown>) => {
      const outputDir = await mkdtemp(path.join(tmpdir(), "typespec-bicep-mapping-"));
      await runTypeSpecEmitter(defaultLogger, mainFile, outputDir, options);
      const types = readTypesJson(await readFile(path.join(outputDir, "test.mapping/2025-01-01/types.json"), "utf8"));
      await rm(outputDir, { recursive: true, force: true });
      const widget = types.find((type) => type.type === TypeBaseKind.ResourceType && type.name === "Test.Mapping/widgets@2025-01-01");
      const gateway = types.find((type) => type.type === TypeBaseKind.ResourceType && type.name === "Test.Mapping/gateways@2025-01-01");
      if (!widget || widget.type !== TypeBaseKind.ResourceType) {
        throw new Error("Expected a widget resource");
      }
      const body = types[widget.body.index];
      const name = body.type === TypeBaseKind.ObjectType ? types[body.properties.name.type.index] : undefined;
      return { pattern: name?.type === TypeBaseKind.StringType ? (name.pattern ?? "") : undefined, hasGateway: gateway !== undefined };
    };

    expect(await namePattern({})).toEqual({ pattern: "^[a-zA-Z0-9-]{3,24}$", hasGateway: true });
    expect(await namePattern({ exclude: ["test.mapping/gate*"], "relax-name-constraints": ["Test.Mapping/widgets"] })).toEqual({ pattern: "", hasGateway: false });
  });
});

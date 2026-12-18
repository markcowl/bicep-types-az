// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import { Enum, resolveEncodedName, getDiscriminatedUnionFromInheritance, getDiscriminator, getDoc, getEncode, getFormat, getNamespaceFullName, getLifecycleVisibilityEnum, getMaxItems, getMaxLength,
  getMaxValue, getMinItems, getMinLength, getMinValue, getPattern, getVisibilityForClass, IntrinsicType, isSecret, Model, ModelProperty,
  NoTarget, Program, Scalar, Type, Union } from "@typespec/compiler";
import { BicepType, DiscriminatedObjectType, ObjectTypeProperty, ObjectTypePropertyFlags, TypeBaseKind, TypeFactory, TypeReference } from "@azure/bicep-types";
import { isPathParam } from "@typespec/http";
import { ProviderDefinition, ResourceDefinition, ResourceDescriptor } from "./resources.js";
import { getFullyQualifiedType } from "./resource-helpers.js";
import { $lib } from "./lib.js";
import { extractLroStates } from "@azure-tools/typespec-azure-core";

const uuidLength = 36;
const uuidPattern = "^[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$";

// Single source of truth for how built-in TypeSpec scalars map to Bicep kinds,
// so classification logic isn't duplicated across the functions that need it.
const STRING_SCALAR_NAMES = new Set(["string", "url", "uuid", "duration", "armResourceIdentifier", "bytes", "plainDate", "plainTime", "utcDateTime", "offsetDateTime"]);
const READ_ONLY_COMMON_TYPES = new Set([
  "SystemData",
  "ManagedOnBehalfOfConfiguration",
  "ProvisioningIssue",
  "ProvisioningIssueProperties",
  "NetworkSecurityPerimeterConfigurationProvisioningState",
  "PrivateEndpointConnectionProvisioningState",
]);
const INTEGER_SCALAR_NAMES = new Set(["int8", "int16", "int32", "int64", "uint8", "uint16", "uint32", "uint64", "integer", "safeint"]);
const FLOAT_SCALAR_NAMES = new Set(["float", "float32", "float64", "decimal", "decimal128", "numeric"]);

type ScalarBaseKind = "string" | "integer" | "float" | "boolean" | "null";

/** Walk a scalar's base-scalar chain and classify it by its built-in root type, if any. */
function getScalarBaseKind(scalar: Scalar): ScalarBaseKind | undefined {
  let current: Scalar | undefined = scalar;
  while (current) {
    if (STRING_SCALAR_NAMES.has(current.name)) return "string";
    if (INTEGER_SCALAR_NAMES.has(current.name)) return "integer";
    if (FLOAT_SCALAR_NAMES.has(current.name)) return "float";
    if (current.name === "boolean") return "boolean";
    if (current.name === "null") return "null";
    current = current.baseScalar;
  }
  return undefined;
}

interface StringConstraints {
  sensitive?: true;
  minLen?: number;
  maxLen?: number;
  pattern?: string;
}

interface NumericConstraints {
  minValue?: number;
  maxValue?: number;
}

// An empty pattern imposes no constraint, so treat it as absent.
function getNonEmptyPattern(program: Program, target: Scalar | ModelProperty): string | undefined {
  return getPattern(program, target) || undefined;
}

/** Resolve a scalar's own string/numeric constraints, applying uuid defaults where applicable. */
function resolveScalarConstraints(program: Program, scalar: Scalar): StringConstraints & NumericConstraints {
  const isUuid = getFormat(program, scalar) === "uuid";

  return {
    sensitive: isSecret(program, scalar) ? true : undefined,
    minLen: getMinLength(program, scalar) ?? (isUuid ? uuidLength : undefined),
    maxLen: getMaxLength(program, scalar) ?? (isUuid ? uuidLength : undefined),
    pattern: getNonEmptyPattern(program, scalar) ?? (isUuid ? uuidPattern : undefined),
    minValue: getIntegerMin(program, scalar),
    maxValue: getIntegerMax(program, scalar),
  };
}

/**
 * Autorest rounds numeric bounds inward to integers. Exclusive bounds are not emitted to swagger
 * by typespec-autorest, so they are ignored.
 */
function getIntegerMin(program: Program, target: Scalar | ModelProperty): number | undefined {
  const min = getMinValue(program, target);
  return min === undefined ? undefined : Math.ceil(min);
}

function getIntegerMax(program: Program, target: Scalar | ModelProperty): number | undefined {
  const max = getMaxValue(program, target);
  return max === undefined ? undefined : Math.floor(max);
}

/** Resolve a property's string constraints, falling back to its scalar base type's constraints. */
function resolvePropertyStringConstraints(program: Program, prop: ModelProperty, baseType: Type): StringConstraints {
  const scalarConstraints = baseType.kind === "Scalar" ? resolveScalarConstraints(program, baseType) : undefined;
  const format = getFormat(program, prop) ?? (baseType.kind === "Scalar" ? getFormat(program, baseType) : undefined);
  const isUuid = format === "uuid";

  return {
    sensitive: isSecret(program, prop) || isSecret(program, baseType) ? true : undefined,
    minLen: getMinLength(program, prop) ?? scalarConstraints?.minLen ?? (isUuid ? uuidLength : undefined),
    maxLen: getMaxLength(program, prop) ?? scalarConstraints?.maxLen ?? (isUuid ? uuidLength : undefined),
    pattern: getNonEmptyPattern(program, prop) ?? scalarConstraints?.pattern ?? (isUuid ? uuidPattern : undefined),
  };
}

/** Resolve a property's numeric constraints, falling back to its scalar base type's constraints. */
function resolvePropertyNumericConstraints(program: Program, prop: ModelProperty, baseType: Type): NumericConstraints {
  const scalarConstraints = baseType.kind === "Scalar" ? resolveScalarConstraints(program, baseType) : undefined;

  return {
    minValue: getIntegerMin(program, prop) ?? scalarConstraints?.minValue,
    maxValue: getIntegerMax(program, prop) ?? scalarConstraints?.maxValue,
  };
}

/**
 * Generate Bicep type definitions for all resources within a provider definition.
 *
 * This is the TypeSpec equivalent of autorest.bicep's type-generator.ts.
 * It converts TypeSpec model types into Bicep-types TypeFactory entries.
 */
export function generateTypes(program: Program, definition: ProviderDefinition): BicepType[] {
  const factory = new TypeFactory();
  const modelDefinitions = new Map<Model, Map<Model, TypeReference>>();
  const mergedModelNames = new Map<Model, Map<Model, string>>();
  const discriminatedElements = new Map<Model, Map<Model, TypeReference>>();
  const modelNames = new Map<Model, string>();
  const usedModelNames = new Set<string>();
  let anonymousModelCount = 0;
  const autorestOptions = program.compilerOptions.options?.["@azure-tools/typespec-autorest"] as Record<string, unknown> | undefined;
  const useReadOnlyStatusSchema = autorestOptions?.["use-read-only-status-schema"] === true;

  function logWarning(message: string) {
    program.trace("typespec-bicep.warning", message);
    $lib.reportDiagnostic(program, {
      code: "emitter-warning",
      target: NoTarget,
      format: { message },
    });
  }

  // --- Name type resolution ---

  function getNameType(fullyQualifiedType: string, definition: ResourceDefinition): TypeReference | undefined {
    // Singletons have a fixed constant name (e.g. "default")
    if (definition.descriptor.constantName) {
      return factory.addStringLiteralType(definition.descriptor.constantName);
    }

    if (definition.relaxNameConstraints) {
      return factory.addStringType();
    }

    const nameProperty = definition.nameProperty;
    if (!nameProperty) {
      logWarning(`Skipping resource type ${fullyQualifiedType}: could not determine name type`);
      return undefined;
    }

    // Use parsePropertyType so constraint decorators (@pattern, @minLength, @maxLength)
    // applied directly to the 'name' property are preserved.
    return parsePropertyType(nameProperty);
  }

  // --- Standard ARM resource properties ---

  function getStandardizedResourceProperties(descriptor: ResourceDescriptor, resourceName: TypeReference): Record<string, ObjectTypeProperty> {
    const type = factory.addStringLiteralType(getFullyQualifiedType(descriptor));

    return {
      id: createObjectTypeProperty(factory.addStringType(), ObjectTypePropertyFlags.ReadOnly | ObjectTypePropertyFlags.DeployTimeConstant, "The resource id"),
      name: createObjectTypeProperty(resourceName, ObjectTypePropertyFlags.Required | ObjectTypePropertyFlags.DeployTimeConstant, "The resource name"),
      type: createObjectTypeProperty(type, ObjectTypePropertyFlags.ReadOnly | ObjectTypePropertyFlags.DeployTimeConstant, "The resource type"),
      apiVersion: createObjectTypeProperty(
        factory.addStringLiteralType(descriptor.apiVersion),
        ObjectTypePropertyFlags.ReadOnly | ObjectTypePropertyFlags.DeployTimeConstant,
        "The resource api version",
      ),
    };
  }

  // --- Resource body processing ---

  function processResourceBody(fullyQualifiedType: string, definition: ResourceDefinition): TypeReference | undefined {
    const { descriptor, putModel, getModel } = definition;
    const bodyModel = putModel ?? getModel;

    const nameTypeRef = getNameType(fullyQualifiedType, definition);
    if (!nameTypeRef) {
      return undefined;
    }

    const resourceProperties = getStandardizedResourceProperties(descriptor, nameTypeRef);

    let resourceDefinition: TypeReference;
    if (bodyModel) {
      // Check for discriminator
      const discriminatorProp = getDiscriminatorProperty(bodyModel);
      if (discriminatorProp) {
        resourceDefinition = factory.addDiscriminatedObjectType(getFullyQualifiedType(descriptor), discriminatorProp, resourceProperties, {});
      } else {
        resourceDefinition = factory.addObjectType(getFullyQualifiedType(descriptor), resourceProperties);
      }

      // Add properties from the model (including inherited ARM envelope properties)
      for (const { propName, putProp, getProp, required } of getObjectProperties(bodyModel, getModel ?? bodyModel)) {
        if (resourceProperties[propName]) {
          continue; // Skip standard properties (id, name, type, apiVersion)
        }

        // Without a PUT the resource is read-only, so its top-level properties are too.
        const property = parseObjectProperty(putModel ? putProp : undefined, putModel ? getProp : (getProp ?? putProp), required);
        if (property) {
          resourceProperties[propName] = property;
        }
      }

      // Handle discriminated subtypes
      if (discriminatorProp) {
        const discriminatedType = factory.lookupType(resourceDefinition) as DiscriminatedObjectType;
        handlePolymorphicType(discriminatedType, bodyModel, getModel ?? bodyModel, !putModel);
      }
    } else {
      resourceDefinition = factory.addObjectType(getFullyQualifiedType(descriptor), resourceProperties);
    }

    return resourceDefinition;
  }

  // --- Resource processing ---

  function processResource(
    fullyQualifiedType: string,
    definitions: ResourceDefinition[],
  ): {
    descriptor: ResourceDescriptor;
    bodyType: TypeReference;
  } | null {
    if (definitions.length > 1) {
      // Multiple definitions for the same type — create discriminated type
      for (const def of definitions) {
        if (!def.descriptor.constantName) {
          logWarning(`Skipping resource type ${fullyQualifiedType}: found multiple definitions for the same type`);
          return null;
        }
      }

      const polymorphicBodies: Record<string, TypeReference> = {};
      for (const def of definitions) {
        const bodyType = processResourceBody(fullyQualifiedType, def);
        if (!bodyType || !def.descriptor.constantName) {
          return null;
        }
        polymorphicBodies[def.descriptor.constantName] = bodyType;
      }

      const discriminatedBodyType = factory.addDiscriminatedObjectType(fullyQualifiedType, "name", {}, polymorphicBodies);

      return {
        descriptor: {
          ...definitions[0].descriptor,
          constantName: undefined,
        },
        bodyType: discriminatedBodyType,
      };
    } else {
      const definition = definitions[0];
      const bodyType = processResourceBody(fullyQualifiedType, definition);
      if (!bodyType) {
        return null;
      }

      return {
        descriptor: definition.descriptor,
        bodyType,
      };
    }
  }

  // --- Main generation loop ---

  function generate(): BicepType[] {
    const { resourcesByType, resourceActions } = definition;

    for (const fullyQualifiedType in resourcesByType) {
      const definitions = resourcesByType[fullyQualifiedType];
      const output = processResource(fullyQualifiedType, definitions);
      if (!output) {
        continue;
      }

      const { descriptor, bodyType } = output;
      factory.addResourceType(`${getFullyQualifiedType(descriptor)}@${descriptor.apiVersion}`, bodyType, descriptor.readableScopes, descriptor.writableScopes);
    }

    // Resource and provider functions (POST actions)
    for (const action of resourceActions) {
      const actionType = `${getFullyQualifiedType(action.descriptor)}`;
      let request: TypeReference | undefined;
      if (action.requestType) {
        request = parseType(action.requestType);
        if (request === undefined) {
          logWarning(`Skipping resource action '${action.actionName}' on '${actionType}': unable to parse its request body type.`);
          continue;
        }
      }

      const response = action.responseType ? parseType(action.responseType) : factory.addAnyType();
      if (response === undefined) {
        logWarning(`Skipping resource action '${action.actionName}' on '${actionType}': unable to parse its response body type.`);
        continue;
      }

      factory.addResourceFunctionType(action.actionName, getFullyQualifiedType(action.descriptor), action.descriptor.apiVersion, response, request);
    }

    return factory.types;
  }

  // --- Type parsing ---

  /** Parse a property's type, applying property-level constraints. */
  function parsePropertyType(prop: ModelProperty, getProp: ModelProperty = prop): TypeReference | undefined {
    const baseType = unwrapNullable(prop.type);
    const getType = unwrapNullable(getProp.type);

    if (baseType.kind === "Model" && isArrayModel(baseType)) {
      const getItemType = getType.kind === "Model" && isArrayModel(getType) ? getType.indexer?.value : undefined;
      const itemType = baseType.indexer?.value ? parseType(baseType.indexer.value, getItemType) : undefined;
      return factory.addArrayType(itemType ?? factory.addAnyType(), getMinItems(program, prop), getMaxItems(program, prop));
    }

    // A numeric wire encoding (unixTimestamp, duration in seconds) is a number in swagger.
    const encode = baseType.kind === "Scalar" ? getEncode(program, prop) : undefined;
    if (encode && ["integer", "float"].includes(getScalarBaseKind(encode.type) ?? "")) {
      return factory.addIntegerType();
    }

    // swagger format "byte" (base64) is untyped in autorest; only base64url is a string.
    if (baseType.kind === "Scalar" && isBytesScalar(baseType)) {
      const sensitive = isSecret(program, prop) || isSecret(program, baseType) ? true : undefined;
      return isBase64Bytes(baseType, prop) ? factory.addAnyType() : factory.addStringType(sensitive);
    }

    if (baseType.kind === "Scalar" && (isIntegerScalar(baseType) || getScalarBaseKind(baseType) === "float")) {
      const { minValue, maxValue } = resolvePropertyNumericConstraints(program, prop, baseType);
      if (minValue !== undefined || maxValue !== undefined) {
        return factory.addIntegerType(minValue, maxValue);
      }
    }

    const { sensitive, minLen, maxLen, pattern } = resolvePropertyStringConstraints(program, prop, baseType);
    if (sensitive || minLen !== undefined || maxLen !== undefined || pattern !== undefined) {
      // If the underlying type is a string-like scalar, generate a constrained string
      if ((baseType.kind === "Scalar" && isStringScalar(baseType)) || (baseType.kind === "Model" && baseType.name === "string")) {
        return factory.addStringType(sensitive, minLen, maxLen, pattern);
      }
    }

    return parseType(prop.type, getProp.type);
  }

  function isBytesScalar(scalar: Scalar): boolean {
    for (let current: Scalar | undefined = scalar; current; current = current.baseScalar) {
      if (current.name === "bytes") {
        return true;
      }
    }
    return false;
  }

  function isBase64Bytes(scalar: Scalar, prop?: ModelProperty): boolean {
    if (!isBytesScalar(scalar)) {
      return false;
    }
    // typespec-autorest emits secret bytes as format "password", a string.
    if ((prop && isSecret(program, prop)) || isSecret(program, scalar)) {
      return false;
    }
    const encoding = (prop && getEncode(program, prop)?.encoding) ?? getEncode(program, scalar)?.encoding;
    return encoding !== "base64url";
  }

  function getInheritedIndexer(model: Model): Type | undefined {
    for (let current: Model | undefined = model; current; current = current.baseModel) {
      if (current.indexer?.value) {
        return current.indexer.value;
      }
    }
    return undefined;
  }

  /** `T | null` is `T` with x-nullable in swagger; Bicep types have no null. */
  function unwrapNullable(type: Type): Type {
    if (type.kind !== "Union") {
      return type;
    }
    const nonNull = [...type.variants.values()].map((variant) => variant.type).filter((t) => !(t.kind === "Intrinsic" && t.name === "null"));
    return nonNull.length === 1 && nonNull.length < type.variants.size ? nonNull[0] : type;
  }

  function isStringScalar(scalar: Scalar): boolean {
    return getScalarBaseKind(scalar) === "string";
  }

  function isIntegerScalar(scalar: Scalar): boolean {
    return getScalarBaseKind(scalar) === "integer";
  }

  function parseType(type: Type, getType: Type = type): TypeReference | undefined {
    switch (type.kind) {
      case "Model":
        return parseModelType(type, getType.kind === "Model" ? getType : type);
      case "Scalar":
        return parseScalarType(type);
      case "Enum":
        return parseEnumType(type);
      case "EnumMember":
        return factory.addStringLiteralType(typeof type.value === "string" ? type.value : (type.value?.toString() ?? type.name));
      case "String":
        return factory.addStringLiteralType(type.value);
      case "Number":
        return factory.addIntegerType();
      case "Boolean":
        return factory.addBooleanType();
      case "Union":
        return parseUnionType(type);
      case "UnionVariant":
        return parseType(type.type);
      case "Intrinsic":
        return parseIntrinsicType(type);
      default:
        logWarning(`Unrecognized type kind: ${type.kind}. Returning 'any'.`);
        return factory.addAnyType();
    }
  }

  function parseModelType(model: Model, getModel: Model = model): TypeReference | undefined {
    // Handle well-known built-in models
    if (isArrayModel(model)) {
      const elementType = model.indexer?.value;
      const itemType = elementType ? parseType(elementType, getModel.indexer?.value) : factory.addAnyType();
      return factory.addArrayType(itemType ?? factory.addAnyType());
    }

    if (isRecordModel(model)) {
      const modelName = getMergedModelName(model, getModel);
      const existing = modelDefinitions.get(model)?.get(getModel);
      if (existing) {
        return existing;
      }
      const valueType = model.indexer?.value;
      const additionalProps = valueType ? parseType(valueType, getModel.indexer?.value) : undefined;
      const ref = factory.addObjectType(modelName || "Record", {}, additionalProps, isSecret(program, model) || undefined);
      cacheModelDefinition(model, getModel, ref);
      return ref;
    }

    // An empty model is an untyped object in swagger, which autorest maps to any.
    if (model.properties.size === 0 && !model.indexer && !model.baseModel && getModel.properties.size === 0 && !getDiscriminator(program, model)) {
      return factory.addAnyType();
    }

    // Check for cached named definition
    const modelName = getMergedModelName(model, getModel);
    const existing = modelDefinitions.get(model)?.get(getModel);
    if (existing) {
      return existing;
    }

    // Build object type
    const properties: Record<string, ObjectTypeProperty> = {};
    const discriminatorProp = getDiscriminatorProperty(model);

    // Swagger subtypes inherit additionalProperties through allOf.
    let additionalProperties: TypeReference | undefined;
    const indexer = getInheritedIndexer(model);
    if (indexer) {
      additionalProperties = parseType(indexer, getInheritedIndexer(getModel));
    }

    let definition: TypeReference;
    if (discriminatorProp) {
      definition = factory.addDiscriminatedObjectType(modelName, discriminatorProp, properties, {});
    } else {
      definition = factory.addObjectType(modelName, properties, additionalProperties, isSecret(program, model) || undefined);
    }

    // Cache before recursing to handle circular references
    cacheModelDefinition(model, getModel, definition);

    // Add properties
    for (const { propName, putProp, getProp, required } of getObjectProperties(model, getModel)) {
      if (discriminatorProp && propName === discriminatorProp) {
        continue; // Skip discriminator property
      }

      const property = parseObjectProperty(putProp, getProp, required);
      if (property) {
        properties[propName] = property;
      }
    }

    // Handle discriminated subtypes
    if (discriminatorProp) {
      const discriminatedType = factory.lookupType(definition) as DiscriminatedObjectType;
      handlePolymorphicType(discriminatedType, model, getModel);
    }

    return definition;
  }

  function parseScalarType(scalar: Scalar): TypeReference {
    const { sensitive, minLen, maxLen, pattern, minValue, maxValue } = resolveScalarConstraints(program, scalar);

    switch (getScalarBaseKind(scalar)) {
      case "string":
        if (isBase64Bytes(scalar)) {
          return factory.addAnyType();
        }
        // Includes "bytes" (base64-encoded) and date/time scalars, which are all represented as strings.
        return factory.addStringType(sensitive, minLen, maxLen, pattern);
      case "boolean":
        return factory.addBooleanType();
      case "integer":
        return factory.addIntegerType(minValue, maxValue);
      case "float":
        return factory.addIntegerType(minValue, maxValue); // Bicep doesn't have float; use int
      case "null":
        return factory.addNullType();
      default:
        logWarning(`Unknown scalar type: ${scalar.name}. Returning 'any'.`);
        return factory.addAnyType();
    }
  }

  function parseEnumType(enumType: Enum): TypeReference {
    const members = [...enumType.members.values()];
    if (members.length === 0) {
      return factory.addStringType();
    }

    const memberTypes = members.filter((member) => typeof member.value !== "number").map((member) => factory.addStringLiteralType(typeof member.value === "string" ? member.value : member.name));

    if (members.some((member) => typeof member.value === "number")) {
      memberTypes.push(factory.addIntegerType());
    }

    return memberTypes.length === 1 ? memberTypes[0] : factory.addUnionType(memberTypes);
  }

  function parseUnionType(union: Union): TypeReference {
    const variants = [...union.variants.values()];
    if (variants.length === 0) {
      return factory.addAnyType();
    }

    const nonNull = variants.map((variant) => variant.type).filter((type) => !(type.kind === "Intrinsic" && type.name === "null"));
    if (nonNull.length === 0) {
      return factory.addAnyType();
    }
    if (nonNull.length === 1) {
      return parseType(nonNull[0]) ?? factory.addAnyType();
    }
    // Swagger can only express enums (literals, optionally open with their scalar); any other
    // union (for example `string | Record<unknown>` or `T | Expression`) is an untyped schema.
    const kinds = new Set(nonNull.map(getEnumValueKind));
    if (kinds.size !== 1 || kinds.has(undefined)) {
      return factory.addAnyType();
    }

    const memberTypes: TypeReference[] = [];
    for (const type of nonNull) {
      const parsed = parseType(type);
      if (parsed !== undefined) {
        memberTypes.push(parsed);
      }
    }

    if (memberTypes.length === 0) {
      return factory.addAnyType();
    }
    if (memberTypes.length === 1) {
      return memberTypes[0];
    }
    return factory.addUnionType(memberTypes);
  }

  /** The primitive kind of a type that can be an enum value or an open enum's base, if any. */
  function getEnumValueKind(type: Type): string | undefined {
    switch (type.kind) {
      case "String":
        return "string";
      case "Number":
        return "number";
      case "Boolean":
        return "boolean";
      case "EnumMember":
        return typeof type.value === "number" ? "number" : "string";
      case "Enum":
        return [...type.members.values()].some((member) => typeof member.value === "number") ? "number" : "string";
      case "Scalar": {
        const kind = getScalarBaseKind(type);
        return kind === "integer" || kind === "float" ? "number" : kind === "string" || kind === "boolean" ? kind : undefined;
      }
      case "Union": {
        const kinds = new Set([...type.variants.values()].map((variant) => variant.type).filter((t) => !(t.kind === "Intrinsic" && t.name === "null")).map(getEnumValueKind));
        return kinds.size === 1 ? [...kinds][0] : undefined;
      }
      case "UnionVariant":
        return getEnumValueKind(type.type);
      default:
        return undefined;
    }
  }

  function parseIntrinsicType(intrinsic: IntrinsicType): TypeReference {
    switch (intrinsic.name) {
      case "null":
        return factory.addNullType();
      case "void":
      case "never":
        return factory.addAnyType();
      default:
        return factory.addAnyType();
    }
  }

  // --- Property helpers ---

  function* getObjectProperties(model: Model, getModel: Model, exclude?: Set<Model>) {
    const put = collectProperties(model, exclude);
    const get = collectProperties(getModel, exclude);
    for (const propName of new Set([...put.properties.keys(), ...get.properties.keys()])) {
      yield { propName, putProp: put.properties.get(propName), getProp: get.properties.get(propName), required: put.required.has(propName) };
    }
  }

  function parseObjectProperty(putProp: ModelProperty | undefined, getProp: ModelProperty | undefined, required = false): ObjectTypeProperty | undefined {
    const prop = putProp ?? getProp;
    if (!prop) {
      return undefined;
    }
    // A resource's @path name in a body (for example a nested resource or a function output) is
    // emitted to swagger as a read-only string without the path parameter's constraints.
    if (isPathParam(program, prop)) {
      return createObjectTypeProperty(factory.addStringType(), ObjectTypePropertyFlags.ReadOnly, getPropertyDescription(prop));
    }
    const propertyType = parsePropertyType(prop, getProp ?? prop);
    if (propertyType === undefined) {
      return undefined;
    }
    let flags = parsePropertyFlags(prop);
    if (required && putProp) {
      flags |= ObjectTypePropertyFlags.Required;
    }
    if (isReadOnlyCommonType(prop.type) || isReadOnlyStatusType(prop.type)) {
      flags |= ObjectTypePropertyFlags.ReadOnly;
    }
    if (!putProp) {
      flags = (flags & ~ObjectTypePropertyFlags.Required) | ObjectTypePropertyFlags.ReadOnly;
    }
    if (!getProp) {
      flags |= ObjectTypePropertyFlags.WriteOnly;
    }
    return createObjectTypeProperty(propertyType, flags, getPropertyDescription(prop));
  }

  function parsePropertyFlags(prop: ModelProperty): ObjectTypePropertyFlags {
    let flags = ObjectTypePropertyFlags.None;

    if (!prop.optional) {
      flags |= ObjectTypePropertyFlags.Required;
    }

    // Use TypeSpec compiler lifecycle visibility APIs
    const lifecycleEnum = getLifecycleVisibilityEnum(program);
    if (lifecycleEnum) {
      const visibilityModifiers = getVisibilityForClass(program, prop, lifecycleEnum);
      const modifierNames = new Set([...visibilityModifiers].map((m) => m.name));

      const hasRead = modifierNames.has("Read");
      const hasCreate = modifierNames.has("Create");
      const hasUpdate = modifierNames.has("Update");
      const writable = hasCreate || hasUpdate;

      if (hasRead && !writable) {
        flags |= ObjectTypePropertyFlags.ReadOnly;
      }
      if (writable && !hasRead) {
        flags |= ObjectTypePropertyFlags.WriteOnly;
      }
    }

    return flags;
  }

  /** ARM common-types definitions that are `readOnly` at the schema level, which autorest applies to referencing properties. */
  function isReadOnlyCommonType(type: Type): boolean {
    if ((type.kind !== "Model" && type.kind !== "Enum" && type.kind !== "Union") || !type.name || !type.namespace) {
      return false;
    }
    return READ_ONLY_COMMON_TYPES.has(type.name) && getNamespaceFullName(type.namespace).startsWith("Azure.ResourceManager");
  }

  /**
   * With `use-read-only-status-schema`, typespec-autorest marks enums and unions holding LRO
   * terminal states (Succeeded, Failed, ...) as readOnly schemas.
   */
  function isReadOnlyStatusType(type: Type): boolean {
    if (!useReadOnlyStatusSchema || (type.kind !== "Enum" && type.kind !== "Union")) {
      return false;
    }
    const [states] = extractLroStates(program, type);
    return states !== undefined;
  }

  function getPropertyDescription(prop: ModelProperty): string | undefined {
    return getDoc(program, prop);
  }

  // --- Discriminated type helpers ---

  function getDiscriminatorProperty(model: Model): string | undefined {
    const discriminator = getDiscriminator(program, model);
    if (discriminator) {
      for (let current: Model | undefined = model; current; current = current.baseModel) {
        const prop = current.properties.get(discriminator.propertyName);
        if (prop) {
          return resolveEncodedName(program, prop, "application/json");
        }
      }
      return discriminator.propertyName;
    }
    return undefined;
  }

  function handlePolymorphicType(discriminatedObjectType: DiscriminatedObjectType, model: Model, getModel: Model = model, readOnly = false): void {
    const discriminator = getDiscriminator(program, model);
    if (!discriminator) return;

    const [discriminatedUnion, diagnostics] = getDiscriminatedUnionFromInheritance(model, discriminator);
    program.reportDiagnostics(diagnostics);
    const [getDiscriminatedUnion, getDiagnostics] = getDiscriminatedUnionFromInheritance(getModel, getDiscriminator(program, getModel) ?? discriminator);
    program.reportDiagnostics(getDiagnostics);

    const variants = new Map([...getDiscriminatedUnion.variants, ...discriminatedUnion.variants]);
    for (const [discriminatorValue, derived] of variants) {
      const objectTypeRef = parseDiscriminatedElement(derived, getDiscriminatedUnion.variants.get(discriminatorValue) ?? derived, model, getModel, readOnly);
      if (objectTypeRef === undefined) {
        logWarning(`Skipping subtype '${String(discriminatorValue)}' of discriminated type '${discriminatedObjectType.name}': unable to parse its model.`);
        continue;
      }

      const objectType = factory.lookupType(objectTypeRef);
      if (objectType.type !== TypeBaseKind.ObjectType) {
        logWarning(`Found unexpected element of discriminated type '${discriminatedObjectType.name}'`);
        continue;
      }

      discriminatedObjectType.elements[discriminatorValue] = objectTypeRef;

      // Add the discriminator property to the subtype
      const discriminatorName = discriminatedObjectType.discriminator;
      const baseDiscriminatorProperty = model.properties.get(discriminator.propertyName);
      const description = objectType.properties[discriminatorName]?.description ?? (baseDiscriminatorProperty ? getPropertyDescription(baseDiscriminatorProperty) : undefined);
      objectType.properties[discriminatorName] = createObjectTypeProperty(factory.addStringLiteralType(discriminatorValue), ObjectTypePropertyFlags.Required, description);
    }
  }

  /** A discriminated subtype holds only the properties its base (the discriminated type) does not, as in autorest. */
  function parseDiscriminatedElement(derived: Model, getDerived: Model, base: Model, getBase: Model, readOnly = false): TypeReference {
    const existing = readOnly ? undefined : discriminatedElements.get(derived)?.get(getDerived);
    if (existing) {
      return existing;
    }
    const ancestors = new Set<Model>();
    for (let current: Model | undefined = base; current; current = current.baseModel) {
      ancestors.add(current);
    }
    for (let current: Model | undefined = getBase; current; current = current.baseModel) {
      ancestors.add(current);
    }
    const properties: Record<string, ObjectTypeProperty> = {};
    const ref = factory.addObjectType(getMergedModelName(derived, getDerived), properties, undefined, isSecret(program, derived) || undefined);
    let byGetModel = discriminatedElements.get(derived);
    if (!byGetModel) {
      byGetModel = new Map();
      discriminatedElements.set(derived, byGetModel);
    }
    if (!readOnly) {
      byGetModel.set(getDerived, ref);
    }
    for (const { propName, putProp, getProp, required } of getObjectProperties(derived, getDerived, ancestors)) {
      // Without a PUT, a resource's top-level properties are read-only (as for non-polymorphic bodies).
      const property = readOnly ? parseObjectProperty(undefined, getProp ?? putProp, required) : parseObjectProperty(putProp, getProp, required);
      if (property) {
        properties[propName] = property;
      }
    }
    return ref;
  }

  // --- Model helpers ---

  function cacheModelDefinition(model: Model, getModel: Model, definition: TypeReference): void {
    let definitions = modelDefinitions.get(model);
    if (!definitions) {
      definitions = new Map();
      modelDefinitions.set(model, definitions);
    }
    definitions.set(getModel, definition);
  }

  function getMergedModelName(model: Model, getModel: Model): string {
    if (model === getModel) {
      return getModelName(model);
    }
    let names = mergedModelNames.get(model);
    if (!names) {
      names = new Map();
      mergedModelNames.set(model, names);
    }
    const existing = names.get(getModel);
    if (existing) {
      return existing;
    }
    const baseName = `${getModelName(model)}Or${getModelName(getModel)}`;
    let name = baseName;
    let suffix = 2;
    while (usedModelNames.has(name)) {
      name = `${baseName}${suffix++}`;
    }
    usedModelNames.add(name);
    names.set(getModel, name);
    return name;
  }

  function getModelName(model: Model): string {
    const existing = modelNames.get(model);
    if (existing) {
      return existing;
    }

    let name = model.name || `AnonymousModel${++anonymousModelCount}`;
    if (usedModelNames.has(name) && model.namespace) {
      name = `${getNamespaceFullName(model.namespace)}.${name}`;
    }

    let suffix = 2;
    const baseName = name;
    while (usedModelNames.has(name)) {
      name = `${baseName}${suffix++}`;
    }

    modelNames.set(model, name);
    usedModelNames.add(name);
    return name;
  }

  function isArrayModel(model: Model): boolean {
    return model.indexer !== undefined && model.indexer.key.name === "integer";
  }

  function isRecordModel(model: Model): boolean {
    return model.name === "Record" && model.indexer !== undefined;
  }

  /**
   * Collect a model's payload properties as autorest sees them: when a subtype redeclares an
   * inherited property, the ancestor's declaration wins (autorest keys properties over the schema
   * and then its parents), except that a redeclaration can make the property required.
   */
  function collectProperties(model: Model, exclude?: Set<Model>): { properties: Map<string, ModelProperty>; required: Set<string> } {
    const properties = new Map<string, ModelProperty>();
    const required = new Set<string>();
    for (const [name, prop] of getAllProperties(model, exclude)) {
      if (!prop.optional && !isPathParam(program, prop)) {
        required.add(name);
      }
      if (!properties.has(name)) {
        properties.set(name, prop);
      }
    }
    return { properties, required };
  }

  function* getAllProperties(model: Model, exclude?: Set<Model>): IterableIterator<[string, ModelProperty]> {
    if (exclude?.has(model)) {
      return;
    }
    // Include inherited properties from base models
    if (model.baseModel) {
      yield* getAllProperties(model.baseModel, exclude);
    }

    // Include own properties, under their JSON wire names
    for (const prop of model.properties.values()) {
      yield [resolveEncodedName(program, prop, "application/json"), prop];
    }
  }

  function createObjectTypeProperty(type: TypeReference, flags: ObjectTypePropertyFlags, description?: string): ObjectTypeProperty {
    const normalizedDescription = description?.replaceAll('\\"', '"').trim();

    return {
      type,
      flags,
      description: normalizedDescription || undefined,
    };
  }

  return generate();
}

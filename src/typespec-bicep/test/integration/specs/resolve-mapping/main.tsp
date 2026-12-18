// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

// Mapping and filter rules of the resolveArmResources-based emitter, compared with what
// autorest.bicep generates from the equivalent swagger.

import "@typespec/http";
import "@typespec/rest";
import "@typespec/versioning";
import "@azure-tools/typespec-azure-resource-manager";

using TypeSpec.Http;
using TypeSpec.Rest;
using TypeSpec.Versioning;
using Azure.ResourceManager;

@armProviderNamespace
@service(#{ title: "Test.Mapping" })
@versioned(Versions)
namespace Test.Mapping;

enum Versions {
  v2025_01_01: "2025-01-01",
}

interface Operations extends Azure.ResourceManager.Operations {}

model Widget is TrackedResource<WidgetProperties> {
  ...ResourceNameParameter<
    Widget,
    KeyName = "widgetName",
    SegmentName = "widgets"
  >;
}

model WidgetProperties {
  value?: string;

  /** Unix timestamps are integers in Bicep. */
  @encode(DateTimeKnownEncoding.unixTimestamp, int64)
  expiresAt?: utcDateTime;

  /** Bicep types have no null. */
  note?: string | null;

  /** An inline empty object is any. */
  flags?: {};

  /** A named empty model is any too. */
  extra?: EmptySettings;

  /** Number constraints are kept on floats, which are int in Bicep. */
  @minValue(0)
  @maxValue(1)
  ratio?: float64;

  /** A duration encoded as seconds is an integer. */
  @encode(DurationKnownEncoding.seconds, int32)
  timeout?: duration;

  /** Float bounds are rounded inward to integers. */
  @minValue(0.1)
  @maxValue(9.5)
  weight?: float64;

  /** base64 bytes are untyped; base64url bytes are a string. */
  blob?: bytes;

  @encode("base64url")
  token?: bytes;

  /** Properties use their JSON wire name. */
  @encodedName("application/json", "wire_name")
  wireName?: string;

  /** A nullable secret keeps its sensitivity. */
  @secret
  key?: string | null;

  /** A union swagger cannot express as an enum is any. */
  setting?: string | Record<unknown>;

  /** A subtype referenced directly keeps the base discriminator type; it inherits additionalProperties. */
  shape?: Circle;

  /** A discriminated base is a discriminated object whose elements omit base properties. */
  shapes?: Shape[];
}

@discriminator("kind")
model Shape {
  ...Record<unknown>;
  kind: ShapeKind;
}

union ShapeKind {
  string,
  "circle",
  "square",
}

model Circle extends Shape {
  kind: "circle";
  radius?: int32;
}

model Square extends Shape {
  kind: "square";
}

model WidgetItems is Array<Secrets>;

model EmptySettings {}

union PolicyOperationKind {
  "add",
  "remove",
}

model PolicyParameters {
  name?: string;
  properties?: Secrets;
}

model Secrets {
  secret?: string;

  /** A nested resource's name is a read-only string without constraints. */
  widget?: Widget;
}

@armResourceOperations
interface Widgets {
  get is ArmResourceRead<Widget>;
  createOrUpdate is ArmResourceCreateOrReplaceSync<Widget>;

  /** A non-list action becomes a function named after its path segment. */
  start is ArmResourceActionNoContentSync<Widget, void>;

  /** The 'list' prefix is lower-cased. */
  @action("ListSecrets")
  listSecrets is ArmResourceActionSync<Widget, void, Secrets>;

  /** A request body declared as `model X is Array<T>` is an array. */
  addItems is ArmResourceActionSync<Widget, WidgetItems, Secrets>;

  /** A long-running action with no response body returns its final result. */
  refresh is ArmResourceActionAsync<Widget, void, Secrets>;

  /** A required query parameter Bicep cannot supply: skipped. */
  rotate is ArmResourceActionSync<
    Widget,
    void,
    Secrets,
    Parameters = {
      @query region: string;
    }
  >;
}

/** A singleton child: the name is the constant 'default'. */
@singleton
@parentResource(Widget)
model WidgetSetting is ProxyResource<WidgetProperties> {
  ...ResourceNameParameter<
    WidgetSetting,
    KeyName = "settingName",
    SegmentName = "settings",
    NamePattern = ""
  >;
}

@armResourceOperations
interface WidgetSettings {
  get is ArmResourceRead<WidgetSetting>;
  createOrUpdate is ArmResourceCreateOrReplaceSync<WidgetSetting>;
}

/** GET only, returning an ARM resource: readable but not writable. */
@parentResource(Widget)
model Usage is ProxyResource<WidgetProperties> {
  ...ResourceNameParameter<
    Usage,
    KeyName = "usageName",
    SegmentName = "usages"
  >;
}

@armResourceOperations
interface Usages {
  get is ArmResourceRead<Usage>;
}

/** The PUT needs a header Bicep cannot supply, so only the GET is used. */
model Gateway is TrackedResource<WidgetProperties> {
  ...ResourceNameParameter<
    Gateway,
    KeyName = "gatewayName",
    SegmentName = "gateways"
  >;
}

@armResourceOperations
interface Gateways {
  get is ArmResourceRead<Gateway>;
  createOrUpdate is ArmResourceCreateOrReplaceSync<
    Gateway,
    Parameters = {
      @header("x-ms-client-region") region: string;
    }
  >;
}

/** DELETE only: not a Bicep resource. */
@parentResource(Widget)
model Snapshot is ProxyResource<WidgetProperties> {
  ...ResourceNameParameter<
    Snapshot,
    KeyName = "snapshotName",
    SegmentName = "snapshots"
  >;
}

@armResourceOperations
interface Snapshots {
  delete is ArmResourceDeleteSync<Snapshot>;
}

/** List only: not a Bicep resource. */
@parentResource(Widget)
model Report is ProxyResource<WidgetProperties> {
  ...ResourceNameParameter<
    Report,
    KeyName = "reportName",
    SegmentName = "reports"
  >;
}

@armResourceOperations
interface Reports {
  list is ArmResourceListByParent<Report>;
}

@armResourceOperations
interface ProviderActions {
  checkNameAvailability is ArmProviderActionSync<
    Request = Secrets,
    Response = Secrets,
    Scope = SubscriptionActionScope,
    Parameters = {}
  >;
}

/** A POST below an unmodeled 'gadgets' segment: its owner comes from the path (function-owner fallback). */
#suppress "@azure-tools/typespec-azure-resource-manager/arm-resource-interface-requires-decorator" "Function owner fallback coverage"
#suppress "@azure-tools/typespec-azure-core/use-standard-operations" "Function owner fallback coverage"
interface GadgetActions {
  @route("/subscriptions/{subscriptionId}/resourceGroups/{resourceGroupName}/providers/Test.Mapping/widgets/{widgetName}/gadgets/{gadgetName}/reset")
  @post
  reset(
    ...ApiVersionParameter,
    ...SubscriptionIdParameter,
    ...ResourceGroupParameter,
    @path widgetName: string,
    @path gadgetName: string,
  ): ArmResponse<Secrets> | ErrorResponse;
}

alias PolicyParentParameters = {
  ...ApiVersionParameter;
  ...SubscriptionIdParameter;
  ...ResourceGroupParameter;

  @path
  @segment("widgets")
  widgetName: string;
};

alias PolicyParameter = {
  /** The name type comes from this path parameter. */
  @path
  @segment("policies")
  operationKind: PolicyOperationKind;
};

alias PolicyOps = Azure.ResourceManager.Legacy.RoutedOperations<
  PolicyParentParameters,
  PolicyParameter,
  ResourceRoute = #{
    route: "/subscriptions/{subscriptionId}/resourceGroups/{resourceGroupName}/providers/Test.Mapping/widgets/{widgetName}/policies/{operationKind}",
  }
>;

/** A PUT written as an action (as in Microsoft.KeyVault vaults/accessPolicies) is a resource for autorest. */
@armResourceOperations(#{ allowStaticRoutes: true })
interface WidgetPolicies {
  #suppress "@azure-tools/typespec-azure-resource-manager/arm-resource-operation-response" "PUT action coverage"
  @put
  updatePolicy is PolicyOps.ActionSync<
    Widget,
    Request = PolicyParameters,
    Response = ArmResponse<PolicyParameters>
  >;
}

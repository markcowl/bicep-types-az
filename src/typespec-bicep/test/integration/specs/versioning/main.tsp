// Copyright (c) Microsoft Corporation.
// Licensed under the MIT License.

import "@typespec/http";
import "@typespec/rest";
import "@typespec/versioning";
import "@azure-tools/typespec-azure-resource-manager";

using TypeSpec.Http;
using TypeSpec.Rest;
using TypeSpec.Versioning;
using Azure.ResourceManager;

@armProviderNamespace
@service(#{ title: "Test.Versioning" })
@versioned(ApiVersions)
namespace Test.Versioning;

enum ApiVersions {
  old: "2026-04-01-preview",
  current: "2026-09-01-preview",
}

model Account is ProxyResource<AccountProperties> {
  ...ResourceNameParameter<Account, KeyName = "accountName", SegmentName = "accounts">;
}

model AccountProperties {
  @added(ApiVersions.current)
  newProperty?: string;

  @removed(ApiVersions.current)
  oldProperty?: string;

  @renamedFrom(ApiVersions.current, "oldName")
  newName?: string;

  @typeChangedFrom(ApiVersions.current, string)
  changedType?: int32;

  @madeOptional(ApiVersions.current)
  optionalNow?: string;
}

@added(ApiVersions.current)
model NewAccount is ProxyResource<{}> {
  ...ResourceNameParameter<NewAccount, KeyName = "accountName", SegmentName = "newAccounts">;
}

@removed(ApiVersions.current)
model OldAccount is ProxyResource<{}> {
  ...ResourceNameParameter<OldAccount, KeyName = "accountName", SegmentName = "oldAccounts">;
}

@armResourceOperations
interface Accounts {
  get is ArmResourceRead<Account>;
  update is ArmCustomPatchSync<Account, AccountProperties>;
  @added(ApiVersions.current)
  createOrUpdate is ArmResourceCreateOrReplaceSync<Account>;
  @added(ApiVersions.current)
  listKeys is ArmResourceActionSync<Account, {}, Keys>;
  @removed(ApiVersions.current)
  listOldKeys is ArmResourceActionSync<Account, {}, Keys>;
}

@added(ApiVersions.current)
@parentResource(Account)
model PrivateEndpointConnection is PrivateEndpointConnectionResource;

alias PrivateEndpointOperations = PrivateEndpoints<PrivateEndpointConnection>;

@added(ApiVersions.current)
@armResourceOperations
interface PrivateEndpointConnections {
  get is PrivateEndpointOperations.Read<Account>;
  createOrUpdate is PrivateEndpointOperations.CreateOrUpdateAsync<Account>;
}

model Keys {
  @added(ApiVersions.current)
  newKey?: string;
  @removed(ApiVersions.current)
  oldKey?: string;
}

@added(ApiVersions.current)
@armResourceOperations
interface NewAccounts {
  get is ArmResourceRead<NewAccount>;
  createOrUpdate is ArmResourceCreateOrReplaceSync<NewAccount>;
}

@removed(ApiVersions.current)
@armResourceOperations
interface OldAccounts {
  get is ArmResourceRead<OldAccount>;
  createOrUpdate is ArmResourceCreateOrReplaceSync<OldAccount>;
}

interface ProviderActions {
  @added(ApiVersions.current)
  checkNameAvailability is ArmProviderActionSync<
    Request = Keys,
    Response = Keys,
    Scope = SubscriptionActionScope,
    Parameters = {}
  >;
}

@added(ApiVersions.current)
@autoRoute
op checkAvailabilityAtNamespace is ArmProviderActionSync<
  Request = Keys,
  Response = Keys,
  Scope = SubscriptionActionScope
>;

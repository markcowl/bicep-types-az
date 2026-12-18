# Test.Mapping @ 2025-01-01

## Resource Test.Mapping/gateways@2025-01-01
* **Readable Scope(s)**: ResourceGroup
* **Writable Scope(s)**: None
### Properties
* **apiVersion**: '2025-01-01' (ReadOnly, DeployTimeConstant): The resource api version
* **id**: string (ReadOnly, DeployTimeConstant): The resource id
* **location**: string (ReadOnly): The geo-location where the resource lives
* **name**: string {pattern: "^[a-zA-Z0-9-]{3,24}$"} (Required, DeployTimeConstant): The resource name
* **properties**: [WidgetProperties](#widgetproperties) (ReadOnly): The resource-specific properties for this resource.
* **systemData**: [SystemData](#systemdata) (ReadOnly): Azure Resource Manager metadata containing createdBy and modifiedBy information.
* **tags**: [Record](#record) (ReadOnly): Resource tags.
* **type**: 'Test.Mapping/gateways' (ReadOnly, DeployTimeConstant): The resource type

## Resource Test.Mapping/widgets@2025-01-01
* **Readable Scope(s)**: ResourceGroup
* **Writable Scope(s)**: ResourceGroup
### Properties
* **apiVersion**: '2025-01-01' (ReadOnly, DeployTimeConstant): The resource api version
* **id**: string (ReadOnly, DeployTimeConstant): The resource id
* **location**: string (Required): The geo-location where the resource lives
* **name**: string {pattern: "^[a-zA-Z0-9-]{3,24}$"} (Required, DeployTimeConstant): The resource name
* **properties**: [WidgetProperties](#widgetproperties): The resource-specific properties for this resource.
* **systemData**: [SystemData](#systemdata) (ReadOnly): Azure Resource Manager metadata containing createdBy and modifiedBy information.
* **tags**: [Record](#record): Resource tags.
* **type**: 'Test.Mapping/widgets' (ReadOnly, DeployTimeConstant): The resource type

## Resource Test.Mapping/widgets/policies@2025-01-01
* **Readable Scope(s)**: None
* **Writable Scope(s)**: ResourceGroup
### Properties
* **apiVersion**: '2025-01-01' (ReadOnly, DeployTimeConstant): The resource api version
* **id**: string (ReadOnly, DeployTimeConstant): The resource id
* **name**: 'add' | 'remove' (Required, DeployTimeConstant): The resource name
* **properties**: [Secrets](#secrets)
* **type**: 'Test.Mapping/widgets/policies' (ReadOnly, DeployTimeConstant): The resource type

## Resource Test.Mapping/widgets/settings@2025-01-01
* **Readable Scope(s)**: ResourceGroup
* **Writable Scope(s)**: ResourceGroup
### Properties
* **apiVersion**: '2025-01-01' (ReadOnly, DeployTimeConstant): The resource api version
* **id**: string (ReadOnly, DeployTimeConstant): The resource id
* **name**: 'default' (Required, DeployTimeConstant): The resource name
* **properties**: [WidgetProperties](#widgetproperties): The resource-specific properties for this resource.
* **systemData**: [SystemData](#systemdata) (ReadOnly): Azure Resource Manager metadata containing createdBy and modifiedBy information.
* **type**: 'Test.Mapping/widgets/settings' (ReadOnly, DeployTimeConstant): The resource type

## Resource Test.Mapping/widgets/usages@2025-01-01
* **Readable Scope(s)**: ResourceGroup
* **Writable Scope(s)**: None
### Properties
* **apiVersion**: '2025-01-01' (ReadOnly, DeployTimeConstant): The resource api version
* **id**: string (ReadOnly, DeployTimeConstant): The resource id
* **name**: string {pattern: "^[a-zA-Z0-9-]{3,24}$"} (Required, DeployTimeConstant): The resource name
* **properties**: [WidgetProperties](#widgetproperties) (ReadOnly): The resource-specific properties for this resource.
* **systemData**: [SystemData](#systemdata) (ReadOnly): Azure Resource Manager metadata containing createdBy and modifiedBy information.
* **type**: 'Test.Mapping/widgets/usages' (ReadOnly, DeployTimeConstant): The resource type

## Function addItems (Test.Mapping/widgets@2025-01-01)
* **Resource**: Test.Mapping/widgets
* **ApiVersion**: 2025-01-01
* **Input**: [Secrets](#secrets)[]
* **Output**: [Secrets](#secrets)

## Function checkNameAvailability (Test.Mapping@2025-01-01)
* **Resource**: Test.Mapping
* **ApiVersion**: 2025-01-01
* **Input**: [Secrets](#secrets)
* **Output**: [Secrets](#secrets)

## Function listSecrets (Test.Mapping/widgets@2025-01-01)
* **Resource**: Test.Mapping/widgets
* **ApiVersion**: 2025-01-01
* **Output**: [Secrets](#secrets)

## Function refresh (Test.Mapping/widgets@2025-01-01)
* **Resource**: Test.Mapping/widgets
* **ApiVersion**: 2025-01-01
* **Output**: [Secrets](#secrets)

## Function reset (Test.Mapping/widgets/gadgets@2025-01-01)
* **Resource**: Test.Mapping/widgets/gadgets
* **ApiVersion**: 2025-01-01
* **Output**: [Secrets](#secrets)

## Function start (Test.Mapping/widgets@2025-01-01)
* **Resource**: Test.Mapping/widgets
* **ApiVersion**: 2025-01-01
* **Output**: any

## Circle
### Properties
* **kind**: 'circle' | 'square' | string (Required)
* **radius**: int
### Additional Properties
* **Additional Properties Type**: any

## Record
### Properties
### Additional Properties
* **Additional Properties Type**: string

## Secrets
### Properties
* **secret**: string
* **widget**: [Widget](#widget): A nested resource's name is a read-only string without constraints.

## Shape
* **Discriminator**: kind

### Base Properties

### Circle
#### Properties
* **kind**: 'circle' (Required)
* **radius**: int

### Square
#### Properties
* **kind**: 'square' (Required)


## SystemData
### Properties
* **createdAt**: string: The timestamp of resource creation (UTC).
* **createdBy**: string: The identity that created the resource.
* **createdByType**: 'Application' | 'Key' | 'ManagedIdentity' | 'User' | string: The type of identity that created the resource.
* **lastModifiedAt**: string: The timestamp of resource last modification (UTC)
* **lastModifiedBy**: string: The identity that last modified the resource.
* **lastModifiedByType**: 'Application' | 'Key' | 'ManagedIdentity' | 'User' | string: The type of identity that last modified the resource.

## Widget
### Properties
* **id**: string (ReadOnly): Fully qualified resource ID for the resource. Ex - /subscriptions/{subscriptionId}/resourceGroups/{resourceGroupName}/providers/{resourceProviderNamespace}/{resourceType}/{resourceName}
* **location**: string (Required): The geo-location where the resource lives
* **name**: string (ReadOnly): The name of the resource
* **properties**: [WidgetProperties](#widgetproperties): The resource-specific properties for this resource.
* **systemData**: [SystemData](#systemdata) (ReadOnly): Azure Resource Manager metadata containing createdBy and modifiedBy information.
* **tags**: [Record](#record): Resource tags.
* **type**: string (ReadOnly): The type of the resource. E.g. "Microsoft.Compute/virtualMachines" or "Microsoft.Storage/storageAccounts"

## WidgetProperties
### Properties
* **blob**: any: base64 bytes are untyped; base64url bytes are a string.
* **expiresAt**: int: Unix timestamps are integers in Bicep.
* **extra**: any: A named empty model is any too.
* **flags**: any: An inline empty object is any.
* **key**: string {sensitive}: A nullable secret keeps its sensitivity.
* **note**: string: Bicep types have no null.
* **ratio**: int {minValue: 0, maxValue: 1}: Number constraints are kept on floats, which are int in Bicep.
* **setting**: any: A union swagger cannot express as an enum is any.
* **shape**: [Circle](#circle): A subtype referenced directly keeps the base discriminator type; it inherits additionalProperties.
* **shapes**: [Shape](#shape)[]: A discriminated base is a discriminated object whose elements omit base properties.
* **timeout**: int: A duration encoded as seconds is an integer.
* **token**: string
* **value**: string
* **weight**: int {minValue: 1, maxValue: 9}: Float bounds are rounded inward to integers.
* **wire_name**: string: Properties use their JSON wire name.


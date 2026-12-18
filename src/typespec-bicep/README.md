# @azure-tools/typespec-bicep

TypeSpec emitter that generates Bicep type definitions (`types.json` / `types.md`) for Azure Resource Manager
services. It replaces the `@autorest/bicep` path for services described in TypeSpec, and aims to reproduce
the types that autorest generates today from the equivalent swagger in [`generated/`](../../generated).

Resources come from **`resolveArmResources`** (`@azure-tools/typespec-azure-resource-manager`): it says which
resources exist and which operations are their lifecycle operations, actions and lists. The emitter then
applies the filter and mapping rules that `@autorest/bicep` applies to swagger paths. It does not infer
resources from the shape of HTTP routes, except through the tracked [fallbacks](#known-issue-fallbacks).

- [Usage](#usage)
- [Options](#options)
- [How resources are mapped](#how-resources-are-mapped)
- [Known-issue fallbacks](#known-issue-fallbacks)
- [Diagnostics](#diagnostics)
- [Parity with autorest output](#parity-with-autorest-output)
- [Remaining discrepancies and plans](#remaining-discrepancies-and-plans)
- [Tradeoffs and risks](#tradeoffs-and-risks)
- [Tests](#tests)

## Usage

The generator (`src/generator`) runs the emitter for spec folders enabled in
[`src/generator/src/config.ts`](../generator/src/config.ts) (`useTypeSpec`). For a single project:

```yaml
# tspconfig.yaml
emit:
  - "@azure-tools/typespec-bicep"
options:
  "@azure-tools/typespec-bicep":
    emitter-output-dir: "{output-dir}/bicep"
```

```bash
tsp compile .
```

Output, per provider namespace and api-version:

- `{namespace}/{apiVersion}/types.json`: [bicep-types](https://github.com/Azure/bicep-types) type data
- `{namespace}/{apiVersion}/types.md`: readable form of the same data
- `{namespace}/{apiVersion}/plan.json` (with `emit-plan`): every resource and function, where it came from,
  and every resource or operation that was dropped, with the reason

Each api-version in the service's `Versions` enum is resolved separately with
`resolveArmResources(program, { serviceVersions })`. An unversioned service uses the last `Versions` member.

### Moving a spec folder to TypeSpec

TypeSpec output goes to `generated/_tsp/<folder>`. Api-versions that TypeSpec does not describe keep their
autorest output in `generated/_legacy/<folder>`. The index prefers `_tsp` for every provider and api-version it
emits.

```bash
cd src/generator
npm run adopt-typespec -- --base-path keyvault   # moves generated/keyvault* to generated/_legacy
# add `keyvault: true` to useTypeSpec in src/config.ts
npm run generate -- --specs-dir <azure-rest-api-specs> --path-prefix keyvault
npm run diff -- --base origin/main             # semantic diff of the result
```

Enable a folder only when its [parity run](#parity-with-autorest-output) is clean or every remaining
difference is on the accepted list.

## Options

| Option | Default | Purpose |
| --- | --- | --- |
| `include` | `[]` | Resource type patterns (`*` wildcards) to emit even when the filter rules would drop them (for example a GET-only resource whose response is not an ARM resource model). |
| `exclude` | `[]` | Resource type patterns to drop. Wins over `include`. Use it to keep autorest output for a type whose TypeSpec differs on the wire. |
| `fallbacks` | `known-issues` | `none` turns off every [known-issue fallback](#known-issue-fallbacks), which shows what `resolveArmResources` alone produces. |
| `relax-name-constraints` | `[]` | Resource type patterns whose `name` pattern and length constraints are dropped, for parity with less constrained swagger ([#6318](https://github.com/Azure/typespec-azure/issues/6318)). |
| `namespace-casing` | `{}` | Provider namespace casing overrides, keyed case-insensitively. By default the casing comes from the operation path, as in autorest. |
| `emit-plan` | `false` | Also write `plan.json`. |

## How resources are mapped

These rules reproduce `@autorest/bicep` (`src/autorest.bicep/src/resources.ts`, `type-generator.ts`) on the
data `resolveArmResources` returns.

### Which resources are emitted

| Rule | TypeSpec source | autorest equivalent |
| --- | --- | --- |
| A resource is emitted when it has a PUT, or a GET whose response is an ARM resource model. | `lifecycle.createOrUpdate` / `update` with the PUT verb; `lifecycle.read` | a PUT path, or a GET path returning an `x-ms-azure-resource` schema |
| A resource with only DELETE, only PATCH, or only lists and actions is dropped (`resource-filtered`). | `ResolvedResource.operations` | no PUT or GET on the instance path |
| An operation with a required header or query parameter that Bicep cannot supply is skipped (`operation-skipped`). Allowed: `content-type`, `accept`, `if-match`, `if-none-match`, `api-version`, and parameters with defaults. | HTTP operation parameters | required-parameter filter |
| A PUT written as an action (for example a `RoutedOperations` `ActionSync` with `@put`) is a resource. | action whose HTTP verb is PUT | PUT path |
| `{scope}` / `{resourceUri}` extension resources are readable and writable at every scope. | instance path | `getScopeType` |

### How a resource is described

| Field | Rule |
| --- | --- |
| Type | Provider namespace and type segments of the resolved resource, with the casing of the operation path. |
| Readable scopes | Scopes (the part of the path before the last `/providers/`) of the GET operations. |
| Writable scopes | Scopes of the PUT operations. PATCH never makes a resource writable. |
| Name | A literal last segment or a constant path parameter gives a constant name (`@singleton` gives `default`). Otherwise the type of the naming path parameter, with its constraints: an enum parameter gives a union of names. |
| Body | The PUT request body combined with the GET response: request-only properties are write-only and response-only properties read-only. Without a PUT body the GET response is used and its top-level properties are read-only. |
| Enum type segment | `{recordType}`-style type segments expand to one resource type per enum value ([fallback](#known-issue-fallbacks)). |
| Same type at several paths | Definitions that differ only by constant name collapse into one; scopes merge. |

### Types

| TypeSpec | Bicep |
| --- | --- |
| `@encode` with a numeric wire type (`unixTimestamp`, duration in seconds) | `int` |
| `T \| null` | `T`, keeping `@secret` and constraints (Bicep types have no null; autorest ignores `x-nullable`) |
| Union of literals of one kind, optionally with its scalar | union of literals (plus `string` when open) |
| Any other union (`string \| Record<unknown>`, `T \| Expression`, models) | `any` (swagger cannot express it) |
| Empty model, named or inline (no properties, base, indexer or discriminator) | `any` |
| `bytes` (base64) / `bytes` with `@encode("base64url")` or `@secret` | `any` / `string` (`@secret`: sensitive) |
| `float`; `@minValue`/`@maxValue` | `int`; bounds rounded inward to integers. `@minValueExclusive`/`@maxValueExclusive` are ignored (typespec-autorest does not emit them) |
| `model X is Array<T>` | `T[]` |
| Model with an inherited `...Record<T>` | object with additional properties `T` |
| Discriminated model | `DiscriminatedObjectType`; elements hold only the properties the base type does not |
| A subtype that redeclares an inherited property (a discriminator literal, a `@path name`, a narrower `id`) | the ancestor's declaration (autorest takes parent properties last); the property is still required if any declaration requires it |
| A `@path` `name` with no inherited declaration (for example a nested resource in an action response) | read-only `string` without constraints, as swagger emits it |
| ARM common types that are `readOnly` schemas in swagger (`SystemData`, `ManagedOnBehalfOfConfiguration`, `ProvisioningIssue`, ...) | the referencing property is `ReadOnly` |
| Lifecycle visibility `Read` only / `Create`/`Update` only | `ReadOnly` / `WriteOnly` |
| An enum or union holding LRO terminal states (`Succeeded`, `Failed`, ...) when the project sets typespec-autorest's `use-read-only-status-schema` | the referencing property is `ReadOnly` |
| `@encodedName("application/json", ...)` | the property's wire name |

### Functions

Every POST becomes a resource function, named after the last path segment (a `list` prefix is lower-cased).
A POST directly under the provider (`/providers/Ns/action`) is a provider function. Otherwise the owner is the
resolved resource whose instance path is the action's parent path. The request type is the body (if any) and
the output is the first 2xx response body, or the long-running operation's final result when no response has a body.

## Known-issue fallbacks

Each fallback works around a tracked library or spec issue. It reports `fallback-used` with the issue, can be
turned off with `fallbacks: none`, and should be deleted once the issue is fixed.

| Fallback | Issue | What it does |
| --- | --- | --- |
| `library-namespace` | [Azure/typespec-azure#6313](https://github.com/Azure/typespec-azure/issues/6313) | A resource whose model is in an `@armLibraryNamespace` and available in the version, but missing from the versioned result, is taken from the unversioned result. |
| `parameterized-type` | [Azure/typespec-azure#6317](https://github.com/Azure/typespec-azure/issues/6317) | A type segment that is an enum path parameter (`dnsZones/{recordType}`) expands to one resource type per enum value. |
| `unregistered-resource` | PORO ([Azure/typespec-azure#5842](https://github.com/Azure/typespec-azure/issues/5842)) | A PUT, or a GET returning an ARM resource, on an instance path that is not a lifecycle operation of a resolved resource (including `@segment("{param}")` resources that `resolveArmResources` omits) becomes a resource. |
| `function-owner` | PORO wrong-resource ([#5842](https://github.com/Azure/typespec-azure/issues/5842)) | A POST whose parent path is not a resolved resource's instance path is attached to the type derived from its path. |

Spec fixes for the `unregistered-resource` and `function-owner` cases are tracked per spec in the
[parity report burndown](https://github.com/markcowl/azure-rest-api-specs/tree/bicep-parity-report/documentation/typespec-arm-resource-data).

## Diagnostics

All are warnings, so the emitter always produces output.

| Code | Meaning | What to do |
| --- | --- | --- |
| `resource-filtered` | A resolved resource is not emitted (DELETE-only, list-only, no resource GET, non-alphanumeric constant name, parameterized type without a fallback, excluded). | Expected for non-Bicep resources. If Bicep needs it, register the PUT/GET as lifecycle operations, or use `include`. |
| `operation-skipped` | An operation needs a header or query parameter Bicep cannot supply. | Make the parameter optional or give it a default, if the API allows it. |
| `unmapped-path` | An operation path has no provider namespace and type segments the emitter can read. | Check the route. |
| `fallback-used` | A known-issue fallback produced output. | Fix the spec (see the issue), or wait for the library fix. |
| `no-arm-resources` | The program has no ARM provider namespace. | — |
| `missing-api-version` | The api-version of a service could not be found. | Add a `Versions` enum. |
| `emitter-warning` | Other type conversion warnings. | — |

## Parity with autorest output

`npm run tsp-parity` (in `src/generator`) compiles every TypeSpec project that correlates with a
`generated/` folder, using the specs repo's own compiler and ARM library, and compares the result with the same
folder and api-versions in `generated/` using the [semantic diff](../generator/src/diff) (types, flags,
constraints, scopes, names and functions; not descriptions or ordering).

```bash
cd src/generator
npm run tsp-parity -- --specs-dir <azure-rest-api-specs with TypeSpec deps installed> --out-dir ../../.parity
# optional: --folders keyvault,privatedns   --fallbacks none   --reuse   --concurrency 8
#           --baseline tsp-parity/baseline.json         (exit 1 if a folder gains a difference)
#           --write-baseline tsp-parity/baseline.json   (accept this run's differences)
```

`--correlation` defaults to `tsp-parity/correlation.json`, a snapshot of the `findings.json` of the
[TypeSpec ↔ Bicep parity report](https://github.com/markcowl/azure-rest-api-specs/tree/reusable-arm-tools/eng/tools/typespec-bicep-parity),
which maps each `generated/` folder to its TypeSpec projects and the api-versions both describe.
The run writes `parity.json` (every change) and `parity.md` (per-folder counts). `tsp-parity/baseline.json`
holds the reviewed differences of the last accepted run. The
[`typespec-bicep-parity` workflow](../../.github/workflows/typespec-bicep-parity.yml) gates PRs and the nightly
runs (pinned ARM and ARM `next`) on it.

### Corpus status

Run of 2026-12-17 against azure-rest-api-specs (ARM 0.75.1, compiler 1.19.0) and the current `generated/`:

| | Count |
| --- | --- |
| `generated/` folders with TypeSpec projects compared | 295 |
| Resource and function entries compared | 18,855 |
| Folders identical to autorest output | **217** (74%) |
| Folders with differences | 78 |
| Differences (semantic changes) | 5,190 (53,253 before the mapping fixes) |
| Compile or emit errors | 0 |

The 217 identical folders are the first candidates for `useTypeSpec`.

## Remaining discrepancies and plans

Every remaining difference from the corpus run falls in one of these groups. None is a mapping gap the emitter
can close without changing what the spec says. Each group has a plan.

| Group | Size | Cause | Plan |
| --- | --- | --- | --- |
| Autorest definition-name collision | 1,818 changes, awsconnector | Each awsconnector swagger file defines its own `ResourceType` enum. Autorest merges the files and keeps one, so 2024-12-01 `ec2FlowLogs.resourceType` lists 408 unrelated `AWS::...` values. The TypeSpec output matches the swagger file. | Accept: the TypeSpec output is correct. Review once and keep in the baseline. |
| Subtypes autorest omits | 956 changes, 6 folders (recoveryservicesbackup, recoveryservicessiterecovery, dataprotection, billingbenefits, datafactory, security) | The original swagger has intermediate discriminated types (for example `AzureIaaSVMProtectedItem` with subtypes of its own), which autorest leaves out. The converted TypeSpec flattens the hierarchy, so each one is an ordinary subtype and is emitted. | Accept as additive (extra valid variants), or restore the hierarchy in the spec where the intermediate is not a real wire value. Track under the API-mismatch issue ([#6328](https://github.com/Azure/typespec-azure/issues/6328)). |
| Spec and swagger content differ | 1,029 changes, 42 folders | Properties added, removed or renamed (`hostname`/`hostnameV2` in oracle), length and pattern constraints, `@secret`: the TypeSpec and the swagger `generated/` was built from disagree. | API mismatches, not emitter issues. Cross-check each folder with the parity report, then fix the spec or accept the difference under [#6328](https://github.com/Azure/typespec-azure/issues/6328). |
| Resource, version and scope coverage | 359 changes, 25 folders | Entries or scopes on one side only: versions missing from TypeSpec, resources the filter rules drop, operations Bicep cannot call (required header or query parameter). | Missing versions stay on autorest output through the generator merge (`_legacy`). Encoding issues follow the spec burndown. Unclear filters are researched under [#6327](https://github.com/Azure/typespec-azure/issues/6327). |
| Flags | 699 changes, 21 folders; 590 of them in recoveryservicessiterecovery | Mostly nested properties that autorest marks read-only but the current swagger does not. In recoveryservicessiterecovery the current swagger has no `readOnly` on the affected properties, so `generated/` probably predates a swagger change. | Regenerate the folder with autorest from current specs and compare again. Anything left is a spec content difference (#6328). |
| Previous TypeSpec emitter output | 223 changes, `_tsp/cosmos-db` and `_tsp/dns` | Intended changes from this emitter: GET-only resources are read-only, name constraints come from the path parameter, subtype elements omit base properties, nested `name` flags, and dns uses autorest's function name `getDnsResourceReference`. | Accept, and regenerate those folders with this emitter. |
| Other type changes | about 100 changes, 15 folders | Long-running actions whose TypeSpec declares a 200 response the swagger lacks (terraform, chaos, deviceregistry), and a few enum members. | Spec content (#6328). |
| Zero-resource specs | 6 specs | `resolveArmResources` returns nothing. The new encoding rules flag 4 of them. | Spec fixes on the zero-resource burndown. Dell and Qumulo need [#6313](https://github.com/Azure/typespec-azure/issues/6313); the `library-namespace` fallback covers them until then. Keep autorest output meanwhile. |
| Parameterized type segments | 4 specs | `dnsZones/{recordType}`-style types. | The `parameterized-type` fallback for now. Long term, the library exposes the expanded types ([#6317](https://github.com/Azure/typespec-azure/issues/6317)). |
| Name constraints stricter than Bicep's | 6 issues, 3 specs | The TypeSpec constraints are arguably more correct. | `relax-name-constraints` per type until the Bicep team decides ([#6318](https://github.com/Azure/typespec-azure/issues/6318)). |
| Text and format | Descriptions, order, wording | No semantic change. | The semantic diff ignores them. |

## Tradeoffs and risks

| Risk | Mitigation |
| --- | --- |
| Output quality follows spec encoding quality; enabling every folder at once would change types for specs with encoding issues. | Enable folders one at a time when their parity run is clean (`useTypeSpec` plus `adopt-typespec`). |
| Fallbacks become permanent heuristics. | Each is keyed to an issue and reports `fallback-used`; `fallbacks: none` measures progress; delete each when its issue closes. |
| `resolveArmResources` changes between releases. | The ARM peer dependency floor is pinned; run `tsp-parity` against each ARM release (nightly) and compare with the previous run. |
| The semantic diff hides a real difference. | It compares every structural field; only descriptions and order are ignored. Accepted differences are reviewed individually. |
| Rules copied from autorest preserve autorest quirks (functions from every POST, PATCH not writable, no null). | Intentional: the goal is the same Bicep types. Changing a rule is a separate, reviewed decision. |
| The generator loads this emitter from `src/typespec-bicep`, which has its own copy of the ARM library. This works because ARM state keys are global symbols, but the two copies can drift apart. | Keep the emitter's ARM dependency in step with the specs repo. The parity workflow runs against the specs' own library. |
| `generated/` can be older than the specs, so some differences are swagger drift rather than emitter behavior. | Classify each remaining folder against the current swagger before accepting it. Regenerate with autorest when in doubt. |
| Stricter TypeSpec name constraints break existing templates. | `relax-name-constraints` per type until the Bicep team decides ([#6318](https://github.com/Azure/typespec-azure/issues/6318)). |

## Tests

```bash
npm run build
npm test            # unit + integration
npm run test:fix    # re-record integration baselines (BASELINE_RECORD=true)
```

| Scenario | Coverage |
| --- | --- |
| Scope, path, name and function-name helpers; definition collapsing | `test/unit/resource-helpers.test.ts` |
| Tracked/proxy/extension/singleton resources, versioning, separate PUT/GET bodies, discriminators, custom routes | integration baselines `basic`, `firewalls`, `edge-cases`, `separate-bodies`, `versioning` |
| Filter and mapping rules: GET-only, DELETE-only, list-only, skipped required header/query, functions (all POSTs, `list` casing, provider functions, owner fallback, `is Array` bodies, LRO final results), PUT action as resource with enum name, numeric encodings and float bounds, null, empty objects, non-enum unions, bytes, wire names, inherited redeclarations and discriminators, nested resource names | `resolve-mapping` baseline and the "resolveArmResources mapping and filter rules" tests |
| `fallbacks: none`, `include`, `exclude`, `relax-name-constraints` | option tests in `integration.test.ts` |
| Generator per-version merge (`_tsp` over `_legacy`) | `src/generator/test/merge.test.ts` |
| Real services | `npm run tsp-parity` over the spec corpus, gated by `tsp-parity/baseline.json` |

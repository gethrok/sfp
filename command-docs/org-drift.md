# Check an org for metadata drift

Use `sfp org drift` to see which components in a Salesforce org differ from the versions recorded by SFP. Run it before a release to find changes worth reconciling, or in a scheduled CI job to catch changes between releases.

The command reads Salesforce records and retrieves metadata into a temporary directory. It does not deploy, delete, run package hooks, update installation records, or merge retrieved files into your checkout. It removes its temporary directory on success and failure.

## Run your first comparison

1. Authorize the org with the Salesforce CLI. The user needs API access, read access to `SfpowerscriptsArtifact2__c` and its installation fields, and permission to retrieve the metadata being checked.
2. Locate the **original SFP ZIPs or npm tarballs** from the release. SFP checks each selected installation record against the archive's package name, version and recorded commit, when present. A newly built artifact from the current branch can differ from the installed version.
3. Run the check. Replace `production` with your org alias or username.

```sh
sfp org drift -o production --baseline installed --artifactdir ./artifacts
```

Both `installed` and `./artifacts` are defaults. From the directory containing `artifacts/`, you can shorten the command.

```sh
sfp org drift -o production
```

No Salesforce project checkout is required. To see the package versions recorded in the org, run `sfp artifacts query -o production`.

### Fetch missing versions from npm

Configure the registry and credentials for the scope used when publishing your SFP artifacts. The following example looks for local archives first and uses npm for missing versions.

```sh
sfp org drift -o production --scope mycompany
```

For a package named `billing` installed at `1.2.3.4`, the command requests `@mycompany/billing_sfpowerscripts_artifact@1.2.3-4` with npm lifecycle scripts disabled. It uses npm's existing configuration. Keep tokens in your CI secret store. By default, a local archive with the right version but a conflicting commit stops the check.

### Compare several orgs

Authorize each target in the same runner. Repeat `-o` or comma-separate the aliases.

```sh
sfp org drift -o apollon-prod,kces-prod,wbh-prod -o efh-prod,klett-owb-prod --scope mycompany --ignore-errors
```

SFP checks each org sequentially against its own installed versions and alias folders. Different versions alone do not count as drift. Use each deployed alias as the target because a shared `--alias` override is ambiguous. Package and type filters apply to every org.

The matrix contains one row per metadata type and full name with a finding in any org. An `unchanged` cell means SFP verified that component against the org's own baseline. A component outside the selected baseline is marked `outside-baseline`. An inconclusive check is marked `unverified`. A failed org does not prevent later checks. Use `--ignore-errors` to continue within a failed package’s org as well.

```sh
sfp org drift -o apollon-prod,efh-prod --scope mycompany --json > comparison.json
jq '.matrix[] | select(.statuses["efh-prod"] == "modified")' comparison.json
```

Multi-org JSON includes `matrix`, `orgs`, `baseline`, `complete` and `drift`. Each entry in `orgs` has a `target` and either its single-org `report` (including optional diffs) or an `error` message. Any failed or incomplete scan sets exit code 1, taking precedence over code 2 for `--fail-on-drift`. Single-target runs retain the original output format.

### Narrow the comparison

```sh
sfp org drift -o uat -p billing,core -t ApexClass,CustomField
sfp org drift -o production -p env-settings --alias prod
sfp org drift -o production --scope mycompany --exclude-packages env-settings,legacy
```

Use package names from the installation records and Salesforce metadata type names. Both lists accept repeated flags or comma-separated values.

`--exclude-packages` removes named packages from the selection before SFP downloads or extracts them. You can repeat the flag or separate names with commas. When combined with `--packages`, exclusions apply last. Names absent from the org have no effect. At least one package must remain. The report covers only the remaining packages and can still be complete.

### Compare CustomField defaults

Salesforce can omit field settings when retrieving metadata. By default, drift treats an omitted flag and an explicit `false` as equivalent for the following top-level `CustomField` elements.

| Scope | Flags |
| --- | --- |
| All fields | `deprecated`, `externalId`, `trackHistory`, `trackFeedHistory`, `trackTrending`, `required`, `unique`, `caseSensitive` |
| Additional flags on external objects (`__x`) and platform events (`__e`) | `isFilteringDisabled`, `isNameField`, `isSortingDisabled` |

For optional `Lookup` fields, SFP treats omitted `deleteConstraint` as `SetNull`. For `MasterDetail` fields, it treats omitted `writeRequiresMasterRead` as `false`. SFP preserves `relationshipOrder` because zero can identify the primary parent of a junction object. See the [Salesforce Metadata API guide, CustomField](https://resources.docs.salesforce.com/latest/latest/en-us/sfdc/pdf/api_meta.pdf).

Changes to or from `true` remain visible. The rules leave nested settings and checkbox `defaultValue` untouched. To see which flags were explicitly set on each side, run

```sh
sfp org drift -o production --scope mycompany -t CustomField --strict --show-diff
```

### Other drift comparison rules

- An omitted Flow `areMetricsLoggedToDataCloud`, PermissionSet `hasActivationRequired` or PermissionSet `objectPermissions.viewAllFields` compares equal to `false`. Enabling these settings or changing other permissions remains visible.
- Flow `variables`, `formulas`, `constants`, `actionCalls`, `assignments` and `recordLookups` are compared by name when every top-level entry in that collection has a unique name. Nested order, decision rules, screen fields and choices remain significant.
- On Flow screen fields, including nested fields, SFP treats the exact layout with `verticalAlignment.stringValue=top` and `width.stringValue=12` as equivalent to omitted styling. Partial layouts, dynamic values and extra style settings remain visible.
- For Apex class metadata, an omitted status compares equal to `Active`. Trigger status, class deletion and API version changes remain visible.
- For LWC JavaScript, HTML and CSS, Aura text resources and Visualforce pages and components, SFP ignores terminal newline differences. Leading and internal blank lines, indentation and trailing spaces remain significant.

`--strict` disables the default-value, named Flow collection ordering and terminal newline rules for both detection and displayed diffs. XML formatting and Apex whitespace normalization still apply.

### Continue after a package error

```sh
sfp org drift -o production --scope mycompany --ignore-errors --json > drift.json
```

By default, the first package error stops the check. With `--ignore-errors`, SFP continues if it cannot load a package's installed artifact, select its alias folder or retrieve and compare its metadata. SFP retrieves each package separately, which can increase the number of Salesforce API calls. If any batch fails, SFP discards partial findings for that package and keeps results from the others.

Each failed package has `status: "unverified"` and an `error` message in `packages[]`. The message also appears in `warnings`. The component counts in `summary` exclude failed packages. The report sets `complete` to `false` and the command exits with code 1, even when other packages show confirmed drift. To list package failures, run

```sh
jq -r '.packages[]? | select(.status == "unverified") | [.name, .version, .error] | @tsv' drift.json
```

Errors affecting the whole check still stop it. Examples include an incomplete installation query, an unreadable local archive identity and conflicting ownership of a component across packages.

### Check environment-specific packages

For `aliasfy` packages, pass the deployment alias as the target. For example, `sfp org drift -o efh-prod --scope mycompany` can select `main/efh-prod/` directly from the installed artifact. If you pass a username, SFP looks up its Salesforce CLI alias. Use `--alias prod` to override the folder name while keeping the same connection.

Drift uses the same folder selection as installation. When the package contains `main/`, the alias folders and shared `default/` belong under it. Otherwise sfp uses the package directory itself.

- Classic mode (`"aliasfy": true`) searches recursively for the alias and allows a `default/` fallback only in sandboxes.
- Merge mode (`"aliasfy": {"mergeMode": true}`) selects the matching alias folder or falls back to its sibling `default/` in any org. Drift reads the files as packaged, including defaults inherited at build time.

The report records the selected path in `packages[].folder`. If no eligible folder exists, the command reports the package version, mode, path and attempted alias and exits with code 1.

### Look for unexpected components

```sh
sfp org drift -o production --include-unexpected -t ApexClass,Flow
```

This adds an inventory request for each selected type, including types with no components in the baseline. By default this covers all supported types. It reports visible, non-namespaced, unmanaged components absent from the baseline. This option requires all installed packages, so it cannot be combined with `--packages` or `--exclude-packages`. If `--ignore-errors` leaves a package unverified, SFP skips the inventory and adds a warning to avoid reporting that package's components as unexpected. A component managed outside SFP, excluded by ignore rules, or belonging to a skipped package can appear here. Review ownership before taking action.

## Read the report

This example shows two unchanged components and three findings.

```text
Installed baseline for production
  billing@1.2.3.4  4 components

Status      Package   Type          Component           Changed files
modified    billing   ApexClass     InvoiceService      InvoiceService.cls
missing     billing   CustomField   Invoice__c.Tax__c
unexpected  -         Flow          ManualReview

Components: 2 unchanged, 1 modified, 1 missing, 1 unexpected, 0 unverified
```

| Status | Meaning | Suggested action |
| --- | --- | --- |
| `modified` | At least one normalized file differs, was added, or was removed within the component. | Compare the named files with the release archive and reconcile intentional edits in source control. |
| `missing` | Salesforce explicitly reported that a requested member could not be found. | Check the selected org, alias, access and deletion history. |
| `unexpected` | The optional inventory found a component outside the baseline. | Check ownership and whether the component belongs in a package. |
| `unverified` | Salesforce omitted a requested member without confirming its absence. | Check retrieval warnings and the user's permissions. The comparison is incomplete. |
| `unchanged` | The normalized files match. | Counted in the summary only. |

A difference does not identify who made it. Salesforce can add defaults or transform metadata on deployment or retrieval. Prefer reviewing a finding before redeploying anything.

### See which lines changed

Use `--show-diff` to print unified diffs after the findings table. Limit the comparison to a package or metadata type to reduce the amount of source displayed.

```sh
sfp org drift -o production --scope mycompany -p billing -t ApexClass --show-diff
```

```diff
--- installed/InvoiceService.cls
+++ org/InvoiceService.cls
@@ -1,3 +1,3 @@
 public class InvoiceService {
-    private static final Integer BATCH_SIZE = 25;
+    private static final Integer BATCH_SIZE = 50;
 }
```

Lines starting with `-` come from the installed artifact. Lines starting with `+` come from the org. Hunk headers give the start line and line count on each side. SFP shows up to three lines of context on each side of a change. For files added or removed within a component, `/dev/null` marks the absent side. XML is normalized and formatted for comparison, so its line numbers refer to the displayed XML.

With `--json --show-diff`, each modified finding includes a `diffs` array with a `file` and a `patch` for each changed file. A diff that exceeds 2,000 edited lines or 64 KiB, or cannot be rendered, has an `omitted` explanation instead of a patch. The finding and exit code are unaffected. Whole components reported as missing, unexpected or unverified have no file diffs.

```sh
sfp org drift -o production --scope mycompany -p billing --show-diff --json > drift.json
jq -r '.findings[]? | select(.fullName == "InvoiceService") | .diffs[]? | .patch // .omitted' drift.json
```

**Diffs can contain sensitive source code and metadata values.** Source excerpts are off by default. Restrict access to reports that contain them and avoid printing the full JSON in CI logs.

## Use in CI

```sh
status=0
sfp org drift -o production --scope mycompany --fail-on-drift --json > drift.json || status=$?
cat drift.json
exit "$status"
```

| Exit code | Meaning |
| --- | --- |
| `0` | The check completed. By default, confirmed drift is reported without failing the job. With `--fail-on-drift`, this means there was no confirmed drift. |
| `1` | The check failed or was incomplete. This takes precedence over confirmed drift. |
| `2` | The check completed and found drift with `--fail-on-drift` enabled. |

The JSON report has top-level `baseline`, `packages`, `types`, `summary`, `findings`, `warnings`, `complete` and `drift` fields. A failed command can return `error.message` instead. The following jq command extracts modified components from a saved report.

```sh
jq -r '.findings[]? | select(.status == "modified") | [.package, .type, .fullName] | @tsv' drift.json
```

## Coverage and limits

- The command requires at least one full source or unlocked artifact. Data, diff and unknown package types are listed as skipped because they lack a complete metadata snapshot. SFP needs a matching archive to identify the package type. If no components match the selected types, the check fails unless you request an inventory with `--include-unexpected`.
- Supported types are `ApexClass`, `ApexTrigger`, `ApexPage`, `ApexComponent`, `LightningComponentBundle`, `AuraDefinitionBundle`, `CustomField`, `ValidationRule`, `Flow`, `CustomMetadata` and `PermissionSet`. Other types and business data are outside this check.
- SFP compares metadata by type and full name. It honors the artifact's source ignore rules, normalizes line endings and UTF-8 byte order marks, and ignores XML declarations, indentation and property order. It retains picklist order and order-sensitive Flow elements. Reordered permission entries and custom metadata values are treated as equivalent.
- For Apex classes (`.cls`) and triggers (`.trigger`), `sfp org drift` ignores blank lines, indentation and trailing whitespace outside string literals. It preserves whitespace inside strings, including triple-quoted multiline strings, and detects edits to code and comment text. Diff line numbers refer to the normalized source. Companion metadata XML is compared separately.
- Retrieval uses batches of up to 500 components. `--waittime 20` allows 20 minutes per batch instead of the default 10. Salesforce permissions and inventory limits determine what the user can see.
- An absent or incomplete installation history, multiple archives for one version, or conflicting ownership of a component prevents a reliable baseline. Check the release records and narrow the artifact directory or package selection. Installation records can be stale if a deployment skipped artifact updates.
- Run `sfp org drift --help` for the available flags.

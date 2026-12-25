# sfp Community Edition

This is an independently maintained fork of [flxbl-io/sfp](https://github.com/flxbl-io/sfp), which the original maintainers archived on April 27, 2026.

We use AI to help maintain the CLI and make small improvements for teams that still use sfp Community Edition. Our work focuses on bug fixes, dependency updates, and performance improvements.

[Install this fork as `@gethrok/sfp`](#maintained-fork) · [Read the original end-of-life notice](https://github.com/flxbl-io/sfp#readme)

```


         .----------------.  .----------------.  .----------------.
        | .--------------. || .--------------. || .--------------. |
        | |    _______   | || |  _________   | || |   ______     | |
        | |   /  ___  |  | || | |_   ___  |  | || |  |_   __ \   | |
        | |  |  (__ \_|  | || |   | |_  \_|  | || |    | |__) |  | |
        | |   '.___`-.   | || |   |  _|      | || |    |  ___/   | |
        | |  |`\____) |  | || |  _| |_       | || |   _| |_      | |
        | |  |_______.'  | || | |_____|      | || |  |_____|     | |
        | |              | || |              | || |              | |
        | '--------------' || '--------------' || '--------------' |
         '----------------'  '----------------'  '----------------'



```
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)

sfp is a command-line tool for modular Salesforce development and release management. It extends the Salesforce CLI to automate building, testing, and deploying Salesforce metadata, code, and data.

## Key Aspects of sfp:

- Artifact-Centric Approach: sfp packages Salesforce code and metadata into artifacts, along with deployment details, ensuring consistent deployments and simplified version management across environments.
- Best-in-Class Mono Repo Support: Offers robust support for mono repositories, facilitating streamlined development, integration, and collaboration
- Support for Multiple Package Types: sfp accommodates various Salesforce package types with streamlined commands, enabling modular development, independent versioning, and flexible deployment strategies.
- Orchestrate Across Entire Lifecycle:  sfp provides an extensive set of functionality across the entire lifecycle of your Salesforce development.
- End-to-End Observability:  sfp is built with comprehensive metrics that are emitted on every commands providing unparalleled visibility into your ALM process.
Commands

sfp is comprised of a suite of commands to aid in your end to end development cycle for Salesforce.  Starting with the core commands, you are able to perform  basic work flows to to build and deploy artifacts (locally to start, and to a NPM artifact repository after) across environments through the command line.  As you progress in your understanding of the core commands, you can utilized more advanced commands and flags in your CI/CD platform of choice to drive a more complete release process leveraging release definitions, change logs, metrics and much more.

sfp is constantly evolving and being driven by the passionate community that has embraced our ways of working.  We have introduced key utility commands over the years to solve pain points specific to the Salesforce Platform.  The commands have been successfully tested and used on large enterprise-scale implementations.  As we continue to grow the toolset, we hope to introduced more commands to address the future wave of challenges.


## Maintained fork

This fork distributes the CLI as `@gethrok/sfp`. Both `sfp` and `sfpowerscripts` remain available. Use Node.js 24 LTS.

Download the tarball from the [fork's GitHub Releases](https://github.com/gethrok/sfp/releases). Install production dependencies from the extracted package so npm applies the fork's overrides and shrinkwrap:

```sh
install_dir="$HOME/.local/lib/sfp/39.8.1"
mkdir -p "$install_dir" "$HOME/.local/bin"
tar -xzf gethrok-sfp-39.8.1.tgz --strip-components=1 -C "$install_dir"
npm --prefix "$install_dir" ci --omit=dev
ln -sfn "$install_dir/bin/run" "$HOME/.local/bin/sfp"
ln -sfn "$install_dir/bin/run" "$HOME/.local/bin/sfpowerscripts"
"$HOME/.local/bin/sfp" --version
```

For GitHub Packages, configure `@gethrok:registry=https://npm.pkg.github.com` in your npm configuration and authenticate with a token that has read access to the package. Then download the same tarball with `npm pack @gethrok/sfp@39.8.1` and extract it as above. On Windows, run `node path/to/sfp/bin/run` from the extracted installation.

The release publishes `ghcr.io/gethrok/sfp:39.8.1` and `ghcr.io/gethrok/sfp-lite:39.8.1`. Pin an explicit version or image digest in CI. To roll back, reinstall the previous tarball or restore the previous image digest.

### Salesforce network retries

SFP retries transient connection errors on SOQL and Tooling queries, installed artifact reads, drift inventories and status checks for metadata transfers and package installations. Delays use exponential backoff with jitter and a 30-second cap. Set `SFP_NETWORK_RETRIES` to an integer from 0 to 10 to control the number of additional attempts (default 3, 0 disables these retries). Diagnostics go to stderr.

Retries resume polling the same job within its original timeout. This policy never resubmits a deployment or package installation. Salesforce SDK retries and the separate `--retryonfailure` option still apply independently.

### OpenTelemetry

Telemetry is off by default. To export metrics and command traces over OTLP/HTTP JSON, set both an opt-in flag and a collector endpoint in the runner.

```sh
export SFP_OTEL_ENABLED=true
export OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
export OTEL_SERVICE_NAME=sfp
sfp org drift -o apollon-prod,efh-prod --scope mycompany --json > comparison.json
```

The base endpoint receives requests at `/v1/metrics` and `/v1/traces`. For one signal, set only `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` with its full path. The collector can require credentials through `OTEL_EXPORTER_OTLP_HEADERS`. Store those in a masked CI secret and use HTTPS for remote collectors. Set `OTEL_SDK_DISABLED=true` to disable both signals.

Each CLI command exports one span and records `sfp.command.runs` and `sfp.command.duration` (milliseconds) with command name and exit code. Metrics also include SFP counters, gauges and timers under `sfp.*`, `sfp.network.retries`, and aggregate drift counts by status under `sfp.drift.orgs.*` and `sfp.drift.components.*`. Existing StatsD and native exporters continue to work independently.

SFP excludes command arguments, org aliases, metric tags, source, patches and error text from OTLP payloads. Custom metric names and values from `sfp metrics report` are exported, so keep secrets out of those fields. Export requests have a three-second timeout. Collector failures do not change the command exit code.

### Build and verify locally

Run from the repository root:

```sh
npm ci
npm run build
npm test -- --runInBand
npm audit --omit=dev --audit-level=high
npm run manifest
mkdir -p dist
npm pack --pack-destination dist
```

The committed `npm-shrinkwrap.json` pins dependencies for both source builds and installed tarballs. With one release tarball in `dist/`, build the full and lite images from that same tarball:

```sh
docker build -f dockerfiles/sfp.Dockerfile -t sfp:local .
docker build -f dockerfiles/sfp-lite.Dockerfile -t sfp-lite:local .
docker run --rm sfp:local sfp --version
docker run --rm sfp-lite:local sfp --version
```

### Publishing

Run the Release workflow on a branch to verify the package and both images. A pushed tag matching the version in `package.json`, such as `v39.8.1`, publishes the tested tarball to GitHub Packages, attaches it to the GitHub release, and signs the versioned images in GHCR. The workflow uses the fork's GitHub Actions token. To retry publication of an existing tag, run Release on the default branch and enter that tag in `release_tag`.

### CI checks for impact, validation and releases

- `sfp impact package --basebranch origin/main` selects each package's latest eligible tag on the first-parent history of `origin/main` and compares it with `HEAD`. Fetch the base ref, history and package tags before running the command. An unresolved ref fails the command. A package without an eligible tag is marked for build.
- When ApexLink fails or returns no dependencies after a retry for changed Apex, a diff package falls back to all available package tests. If there are no fallback tests for changed Apex, the build fails unless the package explicitly sets `skipTesting`.
- `sfp artifacts fetch` exits with a nonzero status on incomplete downloads. `sfp release` and `sfp repo patch` stop before installing dependencies or overwriting modules. Each release directory must contain one SFP archive per requested package, with matching package name and version in `artifact_metadata.json`. The versions `1.2.3.4` and `1.2.3-4` are equivalent. Custom download scripts must write the requested archives even when the script reports success.

### Detect environment drift

Compare a Salesforce org with the exact SFP artifacts recorded as installed. Place the original ZIPs or npm tarballs in `artifacts/` and replace `production` with your org alias.

```sh
sfp org drift -o production
```

Use `--scope mycompany` to fetch missing archives from npm, `--include-unexpected` to check for additional unmanaged components, or `--json --fail-on-drift` for CI. The command leaves the org and checkout unchanged.

See [Environment drift detection](command-docs/org-drift.md) for setup, supported metadata types, example reports, filtering and exit codes.

### Scratch-org authentication

Pool and validation output contains org identifiers and ordinary URLs. For a fetched org, use the Salesforce CLI authorization already created in the job and pass its username or alias as the target org. For example, run `sf org open --target-org <username-or-alias>` from the same authorized environment. Configure credentials for separate jobs through your CI secret store.

### Aliasified source packages with shared metadata

Set `aliasfy` on a source package in `sfdx-project.json`. Keep `path` pointed at the package itself.

```json
{
  "path": "packages/env-settings",
  "package": "env-settings",
  "versionNumber": "1.0.0.0",
  "aliasfy": { "mergeMode": true }
}
```

Put shared metadata and each org's overrides under `main/`. Name each org folder after its Salesforce CLI alias.

```text
packages/env-settings/
└── main/
    ├── default/
    ├── uat/
    └── prod/
```

Build, installation, drift checks and pool preparation use `main/` when present. Existing packages with no `main/` directory can keep `default/` and their alias folders directly under the package path. Keep all aliases and the shared default at the same level.

At build time sfp copies missing files from `default/` into each sibling alias folder in the artifact. A file with the same relative path in an alias folder takes precedence. The source checkout stays intact. For an org without a matching alias folder, including production, installation falls back to `default/` when it exists.

Inheritance applies to individual files, including files in a multi-file component. For example, an LWC JavaScript override in `prod/` still inherits the HTML and metadata XML from `default/` when those files are absent in `prod/`. Omitting a file from an alias folder does not remove it from the deployed component. Keep complementary files compatible with each other and use a separate package if an environment needs an entirely different file set.

Pool preparation skips merge-mode packages without a shared `default/` directory and external package dependencies used only by those packages. You can still build and install a package without `default/` into an org with a matching alias.

For field history and feed tracking, put `postDeploy/history-tracking.yml` and `postDeploy/feed-tracking.yml` under `default/` for shared settings or under an alias folder for an override. During installation, sfp reads those files from the selected folder in the artifact and logs a warning if it cannot process them.

Apex validation uses test classes and coverage targets from the selected folder, subject to the deployment's ignore rules. If the selection has no test classes, package test execution is skipped.

Use the updated CLI for both build and deployment. Rebuild existing merge-mode artifacts that use `main/<alias>/` to include inherited files. Classic `"aliasfy": true` keeps each alias separate and only falls back to `default/` in sandboxes.

#### Maintainers

List of Maintainers are available in the [link](https://docs.flxbl.io/about-us)

#### Where do I reach for queries?

Please create an issue in the repo for bugs or utilize GitHub Discussions for other queries. Join our [Slack Community](https://launchpass.com/flxblio) as well.


## License
[![FOSSA Status](https://app.fossa.com/api/projects/git%2Bgithub.com%2Fflxblio%2Fsfp.svg?type=large)](https://app.fossa.com/projects/git%2Bgithub.com%2Fflxblio%2Fsfp?ref=badge_large)

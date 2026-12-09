# ⚠️ End of Life Notice - May 2026

> **sfp Community Edition will be sunset in May 2026.**

Thank you for being part of the flxbl community over the last 6 years. It's been a great experience building this out alongside all of you—starting from an Azure DevOps extension put together in a weekend, to a plugin, and eventually to a CLI. Today we have 300+ orgs using it in their CI/CD workflows.

Over the last 2 years, as we started building sfp pro (initially as a means to sustain the overall project), we didn't anticipate the extent of changes we'd introduce to support developers with an experience that removes the need to pause and ponder—staying in your natural flow. We introduced codev and sfp server. sfp server is rapidly evolving into our vision of "devhub++", with codev providing the visual interface on web/desktop and sfp pro cli providing the CLI interface. We're hoping to promote sfp server and codev from beta to v1 at the beginning of April.

All of this means the architecture has changed drastically—community and pro are now two entirely different codebases. The community edition has to be maintained independently, and to be transparent, we haven't been able to ship new features to the community for a while now. It's also become hard to align documentation across both topologies, creating confusion for organisations upgrading or new to the ecosystem.

We've decided to sunset sfp community edition by May 2026. Issues and PRs are no longer being accepted. The repo will remain available if you want to fork and maintain it internally—see the build instructions below.

Thanks once again for your understanding and all your contributions.

### Timeline

| Date | Milestone |
|------|-----------|
| January 2026 | Issues and PR intake closed |
| Feb - April 2026 | Build instructions and Claude instructions added for users who are forking |
| Early May 2026 | Repository archived, docs updated to focus on new terminology |

---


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
![Version](https://img.shields.io/npm/v/@flxbl-io/sfp.svg)
[![GitHub stars](https://img.shields.io/github/stars/flxbl-io/sfp)](https://gitHub.com/flxbl-io/sfp/stargazers/)
[![GitHub contributors](https://img.shields.io/github/contributors/flxbl-io/sfp.svg)](https://github.com/flxbl-io/sfp/graphs/contributors/)
[![License](https://img.shields.io/badge/license-MIT-green)](https://github.com/flxbl-io/sfp/blob/main/LICENSE)

[![DeepScan grade](https://deepscan.io/api/teams/23310/projects/26589/branches/848646/badge/grade.svg)](https://deepscan.io/dashboard#view=project&tid=23310&pid=26589&bid=848646)
[![CodeFactor](https://www.codefactor.io/repository/github/flxbl-io/sfp/badge)](https://www.codefactor.io/repository/github/flxbl-io/sfp)
[![FOSSA Status](https://app.fossa.com/api/projects/git%2Bgithub.com%2Fflxbl-io%2Fsfp.svg?type=shield&issueType=license)](https://app.fossa.com/projects/git%2Bgithub.com%2Fflxbl-io%2Fsfp?ref=badge_shield&issueType=license) [![CII Best Practices](https://bestpractices.coreinfrastructure.org/projects/5614/badge)](https://bestpractices.coreinfrastructure.org/projects/5614)

[![Join slack](https://i.imgur.com/FZZmA3g.png)](https://launchpass.com/flxblio)

sfp is an purpose built  cli based tool specifically designed for modular Salesforce development and release management.   sfp is aimed at streamlining and automating the build, test, and deployment processes of Salesforce metadata,  code and data. It extends sf cli functionalities, focusing on artifact-driven development to enhance DevOps practices within Salesforce projects.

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

### Scratch-org authentication

Pool and validation output contains org identifiers and ordinary URLs. For a fetched org, use the Salesforce CLI authorization already created in the job and pass its username or alias as the target org. For example, run `sf org open --target-org <username-or-alias>` from the same authorized environment. Configure credentials for separate jobs through your CI secret store.

### Aliasified source packages with shared metadata

Set `aliasfy` on a source package in `sfdx-project.json`:

```json
{
  "path": "packages/env-settings",
  "package": "env-settings",
  "versionNumber": "1.0.0.0",
  "aliasfy": { "mergeMode": true }
}
```

Keep shared metadata under `packages/env-settings/default/` and put each org's additions and overrides in a sibling folder named for its Salesforce CLI alias, such as `uat/` or `prod/`. At build time sfp copies missing files from `default/` into each alias folder in the artifact. A file with the same relative path in an alias folder takes precedence. The source checkout stays intact. For an org without a matching alias folder, including production, installation falls back to `default/` when it exists.

Inheritance applies to individual files, including files in a multi-file component. For example, an LWC JavaScript override in `prod/` still inherits the HTML and metadata XML from `default/` when those files are absent in `prod/`. Omitting a file from an alias folder does not remove it from the deployed component. Keep complementary files compatible with each other and use a separate package if an environment needs an entirely different file set.

Pool preparation skips merge-mode packages without a top-level `default/` directory and external package dependencies used only by those packages. You can still build and install a package without `default/` into an org with a matching alias.

For field history and feed tracking, put `postDeploy/history-tracking.yml` and `postDeploy/feed-tracking.yml` under `default/` for shared settings or under an alias folder for an override. During installation, sfp reads those files from the selected folder in the artifact and logs a warning if it cannot process them.

Apex validation uses test classes and coverage targets from the selected folder, subject to the deployment's ignore rules. If the selection has no test classes, package test execution is skipped.

Use the updated CLI for both build and deployment. The existing `"aliasfy": true` setting keeps its sandbox-only fallback behavior.

#### Maintainers

List of Maintainers are available in the [link](https://docs.flxbl.io/about-us)

#### Where do I reach for queries?

Please create an issue in the repo for bugs or utilize GitHub Discussions for other queries. Join our [Slack Community](https://launchpass.com/flxblio) as well.


## License
[![FOSSA Status](https://app.fossa.com/api/projects/git%2Bgithub.com%2Fflxblio%2Fsfp.svg?type=large)](https://app.fossa.com/projects/git%2Bgithub.com%2Fflxblio%2Fsfp?ref=badge_large)

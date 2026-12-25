import { retryRead } from '../../core/utils/NetworkRetry';
import { Org } from '@salesforce/core';
import { ComponentSet } from '@salesforce/source-deploy-retrieve';
import { execFileSync } from 'node:child_process';
import fs from 'fs-extra';
import path from 'node:path';
import ArtifactFetcher from '../../core/artifacts/ArtifactFetcher';
import { resolveAliasDirectory } from '../../core/package/resolveAliasDirectory';
import { isAliasMergeMode, PackageType } from '../../core/package/SfpPackage';
import { convertUsernameToAlias } from '../../core/utils/AliasList';
import { Snapshot, snapshots } from './Components';

export interface BaselineOptions {
    artifactDir: string;
    scope?: string;
    packages?: string[];
    excludePackages?: string[];
    ignoreErrors?: boolean;
    strict?: boolean;
    alias?: string;
    types: string[];
    includeUnexpected?: boolean;
}

interface Installed {
    Name: string;
    Version__c: string;
    CommitId__c?: string;
}

export interface BaselinePackage {
    name: string;
    version: string;
    folder?: string;
    components: number;
    skipped?: string;
    status?: 'unverified';
    error?: string;
}

export interface Expected extends Snapshot {
    package: string;
}

const identity = (name: string, version: string) => `${name}@${version.replace('-', '.')}`;

export function markUnverified(pkg: BaselinePackage, error: unknown) {
    pkg.status = 'unverified';
    pkg.error = error instanceof Error ? error.message : String(error);
}

async function installedRecords(org: Org, { packages, excludePackages }: BaselineOptions): Promise<Installed[]> {
    // The usual installed-artifact helper turns a failed query into an empty list. A drift check must fail instead.
    const conn = org.getConnection();
    const result = await retryRead(() => conn.query<Installed>(
        'SELECT Name, Version__c, CommitId__c FROM SfpowerscriptsArtifact2__c ORDER BY Name',
        { autoFetch: true, maxFetch: 50000 }
    ));
    if (!result.done) throw new Error('The installed artifact query was incomplete.');
    const selected = result.records.filter(record => !packages?.length || packages.includes(record.Name));
    for (const name of packages ?? []) {
        if (!selected.some(record => record.Name === name)) throw new Error(`No installed SFP artifact recorded for ${name}.`);
    }
    if (!selected.length) throw new Error('No installed SFP artifacts recorded in SfpowerscriptsArtifact2__c.');
    const records = selected.filter(record => !excludePackages?.includes(record.Name));
    if (!records.length) throw new Error('No installed packages remain after applying --exclude-packages.');
    if (new Set(records.map(r => r.Name)).size !== records.length) {
        throw new Error('Multiple installation records found for the same package. Resolve the ambiguous baseline first.');
    }
    return records;
}

function download(scope: string, record: Installed, dir: string): string {
    const name = record.Name.toLowerCase();
    const version = record.Version__c.replace(/^(\d+\.\d+\.\d+)\.(\d+)$/, '$1-$2');
    const registryScope = scope.replace(/^@/, '').toLowerCase();
    if (!/^[a-z0-9._~-]+$/.test(registryScope) || !/^[a-z0-9._~-]+$/.test(name) ||
        !/^\d+\.\d+\.\d+(-\d+)?$/.test(version)) {
        throw new Error(`Invalid npm scope, package or version for ${record.Name}. Supply a local archive with --artifactdir.`);
    }
    const spec = `@${registryScope}/${name}_sfpowerscripts_artifact@${version}`;
    try {
        execFileSync('npm', ['pack', spec, '--ignore-scripts', '--pack-destination', dir], { stdio: 'pipe' });
    } catch {
        throw new Error(`Cannot fetch ${spec}. Check npm registry access or supply a local archive with --artifactdir.`);
    }
    const files = ArtifactFetcher.findArtifacts(dir);
    if (files.length !== 1) throw new Error(`Expected one archive for ${spec}.`);
    return files[0];
}

async function sourceDirectory(root: string, pkg: BaselinePackage, org: Org, alias?: string) {
    const { name, version } = pkg;
    const project = fs.readJsonSync(path.join(root, 'sfdx-project.json'));
    const descriptor = project.packageDirectories.find(pkg => pkg.package === name);
    if (!descriptor?.path) throw new Error(`Missing package directory for ${name} in the artifact.`);
    let source = path.resolve(root, descriptor.path);
    if (source !== root && !source.startsWith(root + path.sep)) throw new Error(`Invalid package directory for ${name}.`);
    let folder: string;
    if (descriptor.aliasfy) {
        const selectedAlias = alias ?? await convertUsernameToAlias(org.getUsername());
        folder = await resolveAliasDirectory(source, descriptor.aliasfy, selectedAlias, () => org.isSandbox());
        if (!folder) {
            const mode = isAliasMergeMode(descriptor.aliasfy) ? 'mergeMode' : 'classic';
            throw new Error(
                `Cannot select the installed alias folder for ${name}@${version} ` +
                `(aliasfy ${mode}, path: ${descriptor.path}, alias: ${selectedAlias ?? 'unresolved'}). ` +
                'Check the installed artifact or specify the deployed folder name with --alias.'
            );
        }
        source = path.join(source, folder);
    }
    return { source, folder };
}

async function packageSnapshots(
    org: Org, options: BaselineOptions, temp: string, local: Map<string, string[]>, record: Installed, pkg: BaselinePackage
) {
    const { Name: name, Version__c: version, CommitId__c: commit } = record;
    if (!name || !version) throw new Error(`Incomplete SFP installation record for ${name || 'unknown package'}.`);
    const id = identity(name, version);
    const matches = local.get(id) ?? [];
    if (matches.length > 1) throw new Error(`Multiple archives match ${id}. Use a directory with one matching archive.`);
    const dir = fs.mkdtempSync(path.join(temp, 'artifact-'));
    const file = matches[0] ?? (options.scope && download(options.scope, record, dir));
    if (!file) throw new Error(`Missing installed artifact ${id}. Supply --artifactdir or --scope.`);
    const artifact = ArtifactFetcher.extractArtifact(file, dir);
    if (fs.readdirSync(dir, { recursive: true, withFileTypes: true }).some(entry => entry.isSymbolicLink())) {
        throw new Error(`Cannot inspect symbolic links in ${id}.`);
    }
    const metadata = fs.readJsonSync(artifact.packageMetadataFilePath);
    if (metadata.package_name !== name || !metadata.package_version_number ||
        identity(name, metadata.package_version_number) !== id ||
        (commit && metadata.sourceVersion !== commit)) {
        throw new Error(`Artifact name, version or commit does not match the installation record for ${id}.`);
    }
    const type = metadata.package_type?.toLowerCase();
    if (type !== PackageType.Source && type !== PackageType.Unlocked) {
        pkg.skipped = `${type ?? 'unknown'} package does not provide a complete metadata baseline`;
        return new Map<string, Snapshot>();
    }
    const { source, folder } = await sourceDirectory(artifact.sourceDirectoryPath, pkg, org, options.alias);
    if (folder) pkg.folder = folder;
    return snapshots(ComponentSet.fromSource(source), options.types, options.strict);
}

export async function installedBaseline(org: Org, options: BaselineOptions, temp: string) {
    const records = await installedRecords(org, options);
    const local = new Map<string, string[]>();
    for (const file of ArtifactFetcher.findArtifacts(options.artifactDir)) {
        const { name, version } = ArtifactFetcher.readIdentity(file);
        const id = identity(name, version);
        local.set(id, [...(local.get(id) ?? []), file]);
    }

    const expected = new Map<string, Expected>();
    const packages: BaselinePackage[] = [];
    for (const record of records) {
        const pkg: BaselinePackage = { name: record.Name, version: record.Version__c, components: 0 };
        packages.push(pkg);
        let components: Map<string, Snapshot>;
        try {
            components = await packageSnapshots(org, options, temp, local, record, pkg);
        } catch (error) {
            if (!options.ignoreErrors) throw error;
            markUnverified(pkg, error);
            continue;
        }
        // Ownership conflicts involve more than one package. Never pick an arbitrary winner.
        pkg.components = components.size;
        for (const [componentId, item] of components) {
            if (expected.has(componentId)) {
                throw new Error(`Ambiguous baseline for ${componentId} in ${expected.get(componentId).package} and ${pkg.name}.`);
            }
            expected.set(componentId, { ...item, package: pkg.name });
        }
    }
    // An inventory can still detect additions when no installed package contains the requested type.
    if (!expected.size && !packages.some(pkg => pkg.status === 'unverified') &&
        !(options.includeUnexpected && packages.some(pkg => !pkg.skipped))) {
        throw new Error('No supported metadata matched the installed packages and selected types.');
    }
    return { expected, packages };
}

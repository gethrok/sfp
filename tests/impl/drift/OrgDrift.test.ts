import { Org } from '@salesforce/core';
import { ComponentSet } from '@salesforce/source-deploy-retrieve';
import AdmZip from 'adm-zip';
import fs from 'fs-extra';
import os from 'node:os';
import childProcess from 'node:child_process';
import path from 'node:path';
import { createSync } from 'tar';
import Drift from '../../../src/commands/org/drift';
import * as aliases from '../../../src/core/utils/AliasList';
import { supportedTypes } from '../../../src/impl/drift/Components';
import { detectDrift, DriftOptions } from '../../../src/impl/drift/OrgDrift';

const namespace = 'xmlns="http://soap.sforce.com/2006/04/metadata"';
const apex = `<ApexClass ${namespace}><apiVersion>64.0</apiVersion><status>Active</status></ApexClass>`;
const field = '<fullName>Test__c</fullName><label>Test</label><type>Text</type>';
const classes = { 'classes/Hello.cls': 'public class Hello {}\n', 'classes/Hello.cls-meta.xml': apex };
const installed = { Name: 'core', Version__c: '1.0.0.1', CommitId__c: 'deadbeef' };
const options: DriftOptions = { artifactDir: '', types: supportedTypes, waitMinutes: 1, alias: 'uat' };
let dir: string;
let org: Org;
let query: jest.Mock;
let list: jest.Mock;
let retrieve: jest.Mock;
let checkStatus: jest.Mock;

function baseline(files: Record<string, string>, metadata = {}, descriptor = {}, name = 'core', tarball = false) {
    const source: Record<string, string> = {
        'artifact_metadata.json': JSON.stringify({
            package_name: name, package_type: 'source', package_version_number: '1.0.0-1', sourceVersion: 'deadbeef', ...metadata,
        }),
        'changelog.json': '{}',
        'source/sfdx-project.json': JSON.stringify({ packageDirectories: [{ package: name, path: 'app', ...descriptor }] }),
        'source/.forceignore': '**/Ignored.cls*',
    };
    for (const [file, text] of Object.entries(files)) source['source/app/' + file] = text;
    const prefix = name + '_sfpowerscripts_artifact';
    if (tarball) {
        for (const [file, text] of Object.entries(source)) fs.outputFileSync(path.join(dir, 'package', file), text);
        createSync({ cwd: dir, file: path.join(dir, prefix + '-1.0.0-1.tgz'), gzip: true }, ['package']);
    } else {
        const archive = new AdmZip();
        for (const [file, text] of Object.entries(source)) archive.addFile(prefix + '/' + file, Buffer.from(text));
        archive.writeZip(path.join(dir, prefix + '_1.0.0-1.zip'));
    }
}

// Exercise the real metadata retrieve, manifest generation and MDAPI-to-source conversion.
function live(files: Record<string, string>, messages?: unknown) {
    const zip = new AdmZip();
    zip.addFile('unpackaged/package.xml', Buffer.from(`<Package ${namespace}><version>64.0</version></Package>`));
    for (const [file, text] of Object.entries(files)) zip.addFile('unpackaged/' + file, Buffer.from(text));
    checkStatus.mockResolvedValue({
        done: true, success: true, status: 'Succeeded', id: 'retrieve-id', fileProperties: [],
        zipFile: zip.toBuffer().toString('base64'), messages,
    });
}

function runDriftCommand(targetorg: string, extraFlags = {}) {
    const command: Drift = Object.assign(Object.create(Drift.prototype), {
        parse: async () => ({ flags: { artifactdir: dir, targetorg, waittime: 1, ...extraFlags } }),
        jsonEnabled: () => true,
    });
    return command.run();
}

beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sfp-drift-test-'));
    options.artifactDir = dir;
    query = jest.fn().mockResolvedValue({ records: [installed], done: true });
    list = jest.fn().mockResolvedValue([]);
    retrieve = jest.fn().mockResolvedValue({ id: 'retrieve-id' });
    checkStatus = jest.fn();
    const conn = {
        query, getAuthInfoFields: () => ({ orgId: '00D123456789012' }),
        retrieveMaxApiVersion: async () => '64.0', getApiVersion: () => '64.0',
        metadata: { list, retrieve, checkRetrieveStatus: checkStatus },
    };
    org = {
        getConnection: () => conn, isSandbox: async () => false, getUsername: () => 'user@example.org',
    } as unknown as Org;
});

afterEach(() => {
    jest.restoreAllMocks();
    fs.removeSync(dir);
});

it('compares by metadata identity, including decomposed fields, and flags only explicitly missing members', async () => {
    baseline({
        ...classes,
        'classes/Ignored.cls': 'public class Ignored {}', 'classes/Ignored.cls-meta.xml': apex,
        'objects/Account/Account.object-meta.xml': '<CustomObject><label>Account</label></CustomObject>',
        'objects/Account/fields/Test__c.field-meta.xml': '<CustomField>' + field + '</CustomField>',
        'flows/Gone.flow-meta.xml': '<Flow><label>Gone</label></Flow>',
    });
    live({
        ...classes, 'classes/Hello.cls': 'public class Hello { String secret; }',
        'objects/Account.object': `<CustomObject ${namespace}><fields>${field}</fields></CustomObject>`,
    }, { fileName: 'package.xml', problem: "Entity of type 'Flow' named 'Gone' cannot be found" });
    const operation = jest.spyOn(ComponentSet.prototype, 'retrieve');
    const result = await detectDrift(org, options);
    expect(result.summary).toEqual({ unchanged: 1, modified: 1, missing: 1, unexpected: 0, unverified: 0 });
    expect(result.findings).toEqual([
        { status: 'modified', type: 'ApexClass', fullName: 'Hello', package: 'core', files: ['Hello.cls'] },
        { status: 'missing', type: 'Flow', fullName: 'Gone', package: 'core' },
    ]);
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(retrieve.mock.calls[0][0].unpackaged.types).toContainEqual({ name: 'CustomField', members: ['Account.Test__c'] });
    expect(list).not.toHaveBeenCalled();
    expect(fs.existsSync(operation.mock.calls[0][0].output)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual(['core_sfpowerscripts_artifact_1.0.0-1.zip']);
});

it('normalizes XML formatting, declaration, property order, BOM and line endings, retaining real text changes', async () => {
    baseline(classes, {}, {}, 'core', true);
    live({
        'classes/Hello.cls': '\uFEFFpublic class Hello {}\r\n',
        'classes/Hello.cls-meta.xml': '<?xml version="1.0"?>\n<ApexClass>\n  <status>Active</status>\n  <apiVersion>64.0</apiVersion>\n</ApexClass>',
    });
    expect(await detectDrift(org, options)).toMatchObject({ drift: false, complete: true, summary: { unchanged: 1 } });
    live({ ...classes, 'classes/Hello.cls-meta.xml': apex.replace('64.0', '63.0') });
    expect((await detectDrift(org, options)).findings[0].files).toEqual(['Hello.cls-meta.xml']);
});

it('detects changed and added files in a Lightning bundle', async () => {
    const bundle = {
        'lwc/example/example.js': 'export default class Example {}',
        'lwc/example/example.js-meta.xml': `<LightningComponentBundle ${namespace}><apiVersion>64.0</apiVersion></LightningComponentBundle>`,
        'lwc/example/example.html': '<template>before</template>',
    };
    baseline(bundle);
    live({ ...bundle, 'lwc/example/example.html': '<template>after</template>', 'lwc/example/example.css': ':host {}' });
    const { findings } = await detectDrift(org, options);
    expect(findings).toHaveLength(1);
    expect(findings[0].files).toEqual(['example.css', 'example.html']);
});

it('selects only the deployed alias and honors package and type filters', async () => {
    query.mockResolvedValue({ done: true, records: [installed, { ...installed, Name: 'other' }] });
    baseline({
        'default/classes/Hello.cls': 'public class Hello { String x; }', 'default/classes/Hello.cls-meta.xml': apex,
        'uat/classes/Hello.cls': classes['classes/Hello.cls'], 'uat/classes/Hello.cls-meta.xml': apex,
        'uat/flows/Else.flow-meta.xml': '<Flow/>',
    }, {}, { aliasfy: { mergeMode: true } });
    live(classes);
    const selected = { ...options, packages: ['core'], types: ['ApexClass'] };
    const report = await detectDrift(org, selected);
    expect(report.packages).toEqual([{ name: 'core', version: '1.0.0.1', folder: 'uat', components: 1 }]);
    expect(report.drift).toBe(false);
    const prod = await detectDrift(org, { ...selected, alias: 'prod' });
    expect(prod.packages[0].folder).toBe('default');
    expect(prod.drift).toBe(true);
    const resolveAlias = jest.spyOn(aliases, 'convertUsernameToAlias').mockResolvedValue('uat');
    const inferred = await detectDrift(org, { ...selected, alias: undefined });
    expect(resolveAlias).toHaveBeenCalledWith(org.getUsername());
    expect(inferred.packages[0].folder).toBe('uat');
});

it.each([true, { mergeMode: true }])('uses -o for main/<alias> with aliasfy %j without a reverse lookup', async aliasfy => {
    baseline({
        'main/efh-prod/classes/Hello.cls': classes['classes/Hello.cls'],
        'main/efh-prod/classes/Hello.cls-meta.xml': apex,
        'main/other/classes/Hello.cls': 'public class Hello { String other; }',
        'main/other/classes/Hello.cls-meta.xml': apex,
        'main/default/classes/Hello.cls': 'public class Hello { String shared; }',
        'main/default/classes/Hello.cls-meta.xml': apex,
    }, {}, { aliasfy }, 'core', true);
    live(classes);
    const resolveAlias = jest.spyOn(aliases, 'convertUsernameToAlias').mockResolvedValue('other');
    jest.spyOn(Org, 'create').mockResolvedValue(org);
    const result = await runDriftCommand('efh-prod');
    expect(resolveAlias).not.toHaveBeenCalled();
    expect(result.packages[0]).toMatchObject({ folder: path.join('main', 'efh-prod'), components: 1 });
    expect(result).toMatchObject({ complete: true, drift: false, summary: { unchanged: 1 } });
});

it('honors --alias over -o and resolves a username through the Salesforce alias store', async () => {
    baseline({ 'prod/classes/Hello.cls': classes['classes/Hello.cls'], 'prod/classes/Hello.cls-meta.xml': apex },
        {}, { aliasfy: true });
    live(classes);
    const resolveAlias = jest.spyOn(aliases, 'convertUsernameToAlias').mockResolvedValue('prod');
    const create = jest.spyOn(Org, 'create').mockResolvedValue(org);
    expect((await runDriftCommand('login-alias', { alias: 'prod' })).packages[0].folder).toBe('prod');
    expect(create).toHaveBeenCalledWith({ aliasOrUsername: 'login-alias' });
    expect(resolveAlias).not.toHaveBeenCalled();
    expect((await runDriftCommand(org.getUsername())).packages[0].folder).toBe('prod');
    expect(resolveAlias).toHaveBeenCalledWith(org.getUsername());
});

it('uses main/default in merge mode and only in sandboxes for classic aliasfy', async () => {
    const files = { 'main/default/classes/Hello.cls': classes['classes/Hello.cls'], 'main/default/classes/Hello.cls-meta.xml': apex };
    live(classes);
    baseline(files, {}, { aliasfy: true });
    await expect(detectDrift(org, options)).rejects.toThrow('core@1.0.0.1 (aliasfy classic, path: app, alias: uat)');
    expect(retrieve).not.toHaveBeenCalled();
    const sandbox = jest.spyOn(org, 'isSandbox').mockResolvedValue(true);
    expect((await detectDrift(org, options)).packages[0].folder).toBe(path.join('main', 'default'));
    sandbox.mockResolvedValue(false);
    baseline(files, {}, { aliasfy: { mergeMode: true } });
    expect((await detectDrift(org, options)).packages[0].folder).toBe(path.join('main', 'default'));
});

it('ignores metadata directories inside other aliases when selecting a merge-mode fallback', async () => {
    baseline({ 'other/main/default/classes/Hello.cls': classes['classes/Hello.cls'],
        'other/main/default/classes/Hello.cls-meta.xml': apex }, {}, { aliasfy: { mergeMode: true } });
    await expect(detectDrift(org, options)).rejects.toThrow('core@1.0.0.1 (aliasfy mergeMode, path: app, alias: uat)');
    expect(retrieve).not.toHaveBeenCalled();
});

it('can inventory a type with no installed members but requires at least one full baseline', async () => {
    baseline(classes);
    const selected = { ...options, types: ['Flow'], includeUnexpected: true };
    list.mockResolvedValue([{ fullName: 'ManualFlow' }]);
    const report = await detectDrift(org, selected);
    expect(report.findings).toEqual([{ status: 'unexpected', type: 'Flow', fullName: 'ManualFlow' }]);
    expect(retrieve).not.toHaveBeenCalled();
    await expect(detectDrift(org, { ...selected, includeUnexpected: false })).rejects.toThrow('No supported metadata');
    baseline(classes, { package_type: 'diff' });
    await expect(detectDrift(org, selected)).rejects.toThrow('No supported metadata');
    expect(list).toHaveBeenCalledTimes(1);
});

it('limits unexpected components to unmanaged names absent from the whole baseline', async () => {
    baseline(classes);
    live(classes);
    list.mockImplementation(async ({ type }) => type === 'Flow' ? [{ fullName: 'ManualFlow' }] : [
        { fullName: 'Hello' }, { fullName: 'NewClass', manageableState: 'unmanaged' },
        { fullName: 'ns__Other', namespacePrefix: 'ns' }, { fullName: 'Other', manageableState: 'installed' },
    ]);
    const result = await detectDrift(org, { ...options, types: ['ApexClass', 'Flow'], includeUnexpected: true });
    expect(result.findings).toEqual([
        { status: 'unexpected', type: 'ApexClass', fullName: 'NewClass' },
        { status: 'unexpected', type: 'Flow', fullName: 'ManualFlow' },
    ]);
    await expect(detectDrift(org, { ...options, packages: ['core'], includeUnexpected: true })).rejects.toThrow('all installed');
});

it('reports omitted components and access warnings as incomplete', async () => {
    baseline(classes);
    live({}, [{ problem: 'Insufficient access', fileName: 'package.xml' }]);
    const report = await detectDrift(org, options);
    expect(report).toMatchObject({ complete: false, drift: false, summary: { missing: 0, unverified: 1 } });
    expect(report.warnings).toEqual(['Insufficient access']);
});

it('fails before retrieval if the baseline is absent, stale, ambiguous or incomplete', async () => {
    await expect(detectDrift(org, options)).rejects.toThrow('Missing installed artifact');
    baseline(classes, { sourceVersion: 'wrong' });
    await expect(detectDrift(org, options)).rejects.toThrow('commit does not match');
    baseline(classes);
    baseline(classes, {}, {}, 'core', true);
    await expect(detectDrift(org, options)).rejects.toThrow('Multiple archives');
    query.mockResolvedValue({ done: false, records: [installed] });
    await expect(detectDrift(org, options)).rejects.toThrow('incomplete');
    query.mockResolvedValue({ done: true, records: [] });
    await expect(detectDrift(org, options)).rejects.toThrow('No installed SFP artifacts');
    expect(retrieve).not.toHaveBeenCalled();
});

it('cleans up temporary files when retrieval fails', async () => {
    baseline(classes);
    checkStatus.mockResolvedValue({ done: true, success: false, status: 'Failed', id: 'retrieve-id' });
    const operation = jest.spyOn(ComponentSet.prototype, 'retrieve');
    await expect(detectDrift(org, options)).rejects.toThrow('did not succeed');
    expect(fs.existsSync(operation.mock.calls[0][0].output)).toBe(false);
});

it.each([
    ['modified', true, 2], ['modified', false, 0], ['unverified', true, 1], ['unchanged', true, 0],
])('returns the CI exit code for %s with fail-on-drift=%s', async (state, fail, code) => {
    const initial = process.exitCode;
    try {
        process.exitCode = 0;
        baseline(classes);
        live(state === 'unverified' ? {} : { ...classes, 'classes/Hello.cls': state === 'modified' ? 'changed' : classes['classes/Hello.cls'] });
        jest.spyOn(Org, 'create').mockResolvedValue(org);
        await runDriftCommand('uat', { 'fail-on-drift': fail });
        expect(process.exitCode).toBe(code);
    } finally {
        process.exitCode = initial;
    }
});

it('downloads only the installed npm version with lifecycle scripts disabled and cleans up the tarball', async () => {
    baseline(classes, {}, {}, 'core', true);
    live(classes);
    const filename = 'core_sfpowerscripts_artifact-1.0.0-1.tgz';
    let destination: string;
    const npm = jest.spyOn(childProcess, 'execFileSync').mockImplementation((command, args) => {
        if (!Array.isArray(args)) throw new Error('npm arguments missing');
        destination = args[4];
        fs.copyFileSync(path.join(dir, filename), path.join(destination, filename));
        return Buffer.from('');
    });
    const report = await detectDrift(org, { ...options, artifactDir: path.join(dir, 'empty'), scope: '@example' });
    expect(npm).toHaveBeenCalledWith('npm', [
        'pack', '@example/core_sfpowerscripts_artifact@1.0.0-1', '--ignore-scripts', '--pack-destination', destination,
    ], { stdio: 'pipe' });
    expect(report.summary.unchanged).toBe(1);
    expect(fs.existsSync(destination)).toBe(false);
});

it('rejects unknown filters and conflicting package ownership before retrieval', async () => {
    await expect(detectDrift(org, { ...options, types: ['Typo'] })).rejects.toThrow('Unsupported metadata type');
    await expect(detectDrift(org, { ...options, packages: ['unknown'] })).rejects.toThrow('No installed SFP artifact');
    baseline(classes);
    baseline(classes, {}, {}, 'other');
    query.mockResolvedValue({ records: [installed, { ...installed, Name: 'other' }], done: true });
    await expect(detectDrift(org, options)).rejects.toThrow('Ambiguous baseline for ApexClass:Hello');
    expect(retrieve).not.toHaveBeenCalled();
});

it('includes unlocked sources and identifies skipped diff and data packages', async () => {
    query.mockResolvedValue({
        done: true, records: [installed, { ...installed, Name: 'delta' }, { ...installed, Name: 'seed' }],
    });
    baseline(classes, { package_type: 'unlocked' });
    baseline(classes, { package_type: 'diff' }, {}, 'delta');
    baseline(classes, { package_type: 'data' }, {}, 'seed');
    live(classes);
    const result = await detectDrift(org, options);
    expect(result.summary.unchanged).toBe(1);
    expect(result.packages.filter(pkg => pkg.skipped).map(pkg => pkg.name)).toEqual(['delta', 'seed']);
});

it('distinguishes order-sensitive Flow changes from reordered permission entries', async () => {
    const permissions = (a: string, b: string) => `<PermissionSet ${namespace}>${[a, b].map(name =>
        `<classAccesses><apexClass>${name}</apexClass><enabled>true</enabled></classAccesses>`).join('')}</PermissionSet>`;
    const flow = (a: string, b: string) => `<Flow ${namespace}><decisions><name>Test</name><rules><name>${a}</name></rules><rules><name>${b}</name></rules></decisions></Flow>`;
    baseline({ 'permissionsets/Access.permissionset-meta.xml': permissions('A', 'B'), 'flows/Rule.flow-meta.xml': flow('A', 'B') });
    live({ 'permissionsets/Access.permissionset': permissions('B', 'A'), 'flows/Rule.flow': flow('B', 'A') });
    const report = await detectDrift(org, options);
    expect(report.summary).toMatchObject({ modified: 1, unchanged: 1 });
    expect(report.findings[0].type).toBe('Flow');
});

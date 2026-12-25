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
import { detectDrift, DriftOptions, DriftReport } from '../../../src/impl/drift/OrgDrift';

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
        parse: async () => ({ flags: { artifactdir: dir, targetorg: [targetorg], waittime: 1, ...extraFlags } }),
        jsonEnabled: () => true,
    });
    return command.run() as Promise<DriftReport>;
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

it('ignores trailing whitespace at the end of Apex source and distinguishes class and metadata edits', async () => {
    const body = "public class Hello { String label = 'NF Sequence'; }";
    const source = (text: string, metadata = apex) => ({
        'classes/Hello.cls': text, 'classes/Hello.cls-meta.xml': metadata,
    });
    baseline(source(body + '\n'));
    for (const ending of ['', ' \r\n\r\n']) {
        live(source(body + ending));
        expect(await detectDrift(org, options)).toMatchObject({ drift: false, complete: true, summary: { unchanged: 1 } });
    }

    const changedBody = body.replace('NF Sequence', 'NF  Sequence');
    const changedMetadata = apex.replace('64.0', '63.0');
    live(source(body, changedMetadata));
    expect((await detectDrift(org, options)).findings[0].files).toEqual(['Hello.cls-meta.xml']);
    live(source(changedBody));
    expect((await detectDrift(org, options)).findings[0].files).toEqual(['Hello.cls']);
    live(source(changedBody, changedMetadata));
    expect((await detectDrift(org, options)).findings[0].files).toEqual(['Hello.cls', 'Hello.cls-meta.xml']);
});

it('ignores blank lines, indentation and trailing spaces in Apex classes but keeps comment and code edits', async () => {
    const body = '/**\n * @File Name : Hello.cls\n */\npublic class Hello {\n    Integer count = 1;\n}';
    baseline({ ...classes, 'classes/Hello.cls': '\n' + body + '\n' });
    const formatted = body.replace('    Integer', ' \n\tInteger').replace(/\n/g, '  \r\n') + '\t\n';
    live({ ...classes, 'classes/Hello.cls': formatted });
    const withDiff = { ...options, showDiff: true };
    expect(await detectDrift(org, withDiff)).toMatchObject({ complete: true, drift: false, findings: [], summary: { unchanged: 1 } });

    for (const [before, after] of [['Hello.cls', 'Other.cls'], ['count = 1', 'count = 2']]) {
        live({ ...classes, 'classes/Hello.cls': formatted.replace(before, after) });
        const report = await detectDrift(org, withDiff);
        const diff = report.findings[0].diffs[0];
        if (!('patch' in diff)) throw new Error(diff.omitted);
        const edits = diff.patch.split('\n').filter(line => /^[+-](?![+-])/.test(line));
        expect(edits).toEqual([expect.stringContaining(before), expect.stringContaining(after)]);
    }
});

it('normalizes Apex trigger formatting while preserving changes to trigger logic', async () => {
    const trigger = (body: string) => ({
        'triggers/Hello.trigger': body,
        'triggers/Hello.trigger-meta.xml': `<ApexTrigger ${namespace}><apiVersion>64.0</apiVersion><status>Active</status></ApexTrigger>`,
    });
    const body = 'trigger Hello on Account (before insert) {\n    System.debug(Trigger.size);\n}';
    baseline(trigger(body));
    const formatted = '\n\t' + body.replace('    System', '  \n\tSystem') + '  \n\n';
    live(trigger(formatted));
    expect((await detectDrift(org, options)).summary.unchanged).toBe(1);
    live(trigger(formatted.replace('before insert', 'after insert')));
    expect((await detectDrift(org, options)).findings[0].files).toEqual(['Hello.trigger']);
});

it('preserves indentation, trailing spaces and blank lines in multiline Apex strings', async () => {
    const body = "public class Hello {\n    String text = '''\n  first  \n\nsecond\n''';\n}";
    baseline({ ...classes, 'classes/Hello.cls': body });
    live({ ...classes, 'classes/Hello.cls': body.replace('    String', '\n\tString') });
    expect((await detectDrift(org, options)).summary.unchanged).toBe(1);
    for (const changed of [body.replace('  first', ' first'), body.replace('first  ', 'first'), body.replace('\n\n', '\n')]) {
        live({ ...classes, 'classes/Hello.cls': changed });
        const report = await detectDrift(org, { ...options, showDiff: true });
        expect(report.findings[0]).toMatchObject({ status: 'modified', diffs: [{ patch: expect.stringContaining('@@') }] });
    }
});

it('keeps whitespace changes in non-Apex source visible', async () => {
    const bundle = {
        'lwc/example/example.js': 'export default class Example {}\n',
        'lwc/example/example.js-meta.xml': `<LightningComponentBundle ${namespace}><apiVersion>64.0</apiVersion></LightningComponentBundle>`,
    };
    baseline(bundle);
    live({ ...bundle, 'lwc/example/example.js': '\n' + bundle['lwc/example/example.js'] });
    expect((await detectDrift(org, options)).findings[0].files).toEqual(['example.js']);
});

it('shows installed-to-org unified diffs only on request, preserving whitespace inside Apex literals', async () => {
    const body = "public class Hello {\n    String label = 'NF Sequence';\n}\n";
    baseline({ ...classes, 'classes/Hello.cls': body });
    live({
        'classes/Hello.cls': body.replace('NF Sequence', 'NF  Sequence').replace(/\n/g, '\r\n'),
        'classes/Hello.cls-meta.xml': apex.replace('64.0', '63.0'),
    });
    jest.spyOn(Org, 'create').mockResolvedValue(org);
    const summaryOnly = await runDriftCommand('uat');
    expect(summaryOnly.findings[0]).not.toHaveProperty('diffs');
    expect(JSON.stringify(summaryOnly)).not.toContain('Sequence');
    const report = await runDriftCommand('uat', { 'show-diff': true });
    expect(report.summary).toEqual(summaryOnly.summary);
    expect(report.findings[0].diffs).toEqual([
        { file: 'Hello.cls', patch: expect.stringContaining('--- installed/Hello.cls\n+++ org/Hello.cls\n@@ -1,3 +1,3 @@') },
        { file: 'Hello.cls-meta.xml', patch: expect.stringContaining('-  <apiVersion>64.0</apiVersion>\n+  <apiVersion>63.0</apiVersion>') },
    ]);
    expect(report.findings[0].diffs[0]).toMatchObject({
        patch: expect.stringContaining("-    String label = 'NF Sequence';\n+    String label = 'NF  Sequence';"),
    });
    expect(JSON.stringify(report)).not.toContain(dir);
});

it('renders added and deleted bundle files without including unchanged files', async () => {
    const bundle = {
        'lwc/example/example.js': 'export default class Example {}',
        'lwc/example/example.js-meta.xml': `<LightningComponentBundle ${namespace}><apiVersion>64.0</apiVersion></LightningComponentBundle>`,
    };
    baseline({ ...bundle, 'lwc/example/example.css': 'div { color: red; }\n' });
    live({ ...bundle, 'lwc/example/example.html': '<template>Added</template>\n' });
    const report = await detectDrift(org, { ...options, showDiff: true, ignoreErrors: true });
    expect(report.findings[0].diffs).toEqual([
        { file: 'example.css', patch: expect.stringContaining('--- installed/example.css\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-div') },
        { file: 'example.html', patch: expect.stringContaining('--- /dev/null\n+++ org/example.html\n@@ -0,0 +1,1 @@\n+<template>') },
    ]);
});

it('keeps a confirmed finding when its diff is too large to include', async () => {
    baseline(classes);
    live({ ...classes, 'classes/Hello.cls': 'public class Hello {} //' + 'x'.repeat(65536) });
    const report = await detectDrift(org, { ...options, showDiff: true });
    expect(report).toMatchObject({ complete: true, drift: true, summary: { modified: 1 } });
    expect(report.findings[0].diffs).toEqual([{ file: 'Hello.cls', omitted: expect.stringContaining('64 KiB') }]);
});

it('treats omitted CustomField.deprecated as false while retaining real field changes', async () => {
    const definition = `<fullName>SampleHeader__c</fullName>
        <description>A sample header of the request</description>
        <inlineHelpText>A sample header of the request</inlineHelpText>
        <label>Sample Header</label><length>131000</length>
        <trackHistory>false</trackHistory><trackTrending>false</trackTrending>
        <type>LongTextArea</type><visibleLines>10</visibleLines>`;
    const fieldPath = 'objects/ApiEndpoint__c/fields/SampleHeader__c.field-meta.xml';
    const packaged = (xml: string) => baseline({
        'objects/ApiEndpoint__c/ApiEndpoint__c.object-meta.xml': '<CustomObject><label>API Endpoint</label></CustomObject>',
        [fieldPath]: `<CustomField ${namespace}>${xml}</CustomField>`,
    });
    const retrieved = (xml: string) => live({
        'objects/ApiEndpoint__c.object': `<CustomObject ${namespace}><fields>${xml}</fields></CustomObject>`,
    });
    const explicit = definition.replace('</fullName>', '</fullName><deprecated>false</deprecated>');
    packaged(definition);
    retrieved(explicit);
    expect(await detectDrift(org, options)).toMatchObject({ complete: true, drift: false, summary: { unchanged: 1 } });

    for (const changed of [explicit.replace('false</deprecated>', 'true</deprecated>'), explicit.replace('131000', '130000')]) {
        retrieved(changed);
        expect((await detectDrift(org, options)).findings).toEqual([
            expect.objectContaining({ status: 'modified', type: 'CustomField', fullName: 'ApiEndpoint__c.SampleHeader__c' }),
        ]);
    }

    packaged(explicit);
    retrieved(definition);
    expect((await detectDrift(org, options)).summary.unchanged).toBe(1);
});

it('treats omitted CustomField.externalId as false in both comparisons and displayed diffs', async () => {
    const message = '<fullName>Message__c</fullName><label>Message</label><length>32768</length>' +
        '<type>LongTextArea</type><visibleLines>3</visibleLines>';
    const explicit = '<externalId>false</externalId>' + message;
    const compare = (packaged: string, retrieved: string) => {
        baseline({
            'objects/Debug__c/Debug__c.object-meta.xml': '<CustomObject><label>Debug</label></CustomObject>',
            'objects/Debug__c/fields/Message__c.field-meta.xml': `<CustomField ${namespace}>${packaged}</CustomField>`,
        });
        live({ 'objects/Debug__c.object': `<CustomObject ${namespace}><fields>${retrieved}</fields></CustomObject>` });
        return detectDrift(org, { ...options, showDiff: true });
    };

    for (const [packaged, retrieved] of [[explicit, message], [message, explicit]]) {
        expect(await compare(packaged, retrieved)).toMatchObject({
            complete: true, drift: false, summary: { unchanged: 1 }, findings: [],
        });
    }

    const changed = await compare(explicit, message.replace('32768', '65536'));
    expect(changed.findings[0]).toMatchObject({
        status: 'modified', fullName: 'Debug__c.Message__c',
        diffs: [{ patch: expect.stringContaining('+  <length>65536</length>') }],
    });
    expect(JSON.stringify(changed.findings)).not.toContain('externalId');
});

it.each([['true', ''], ['', 'true'], ['true', 'false'], ['false', 'true']])(
    'reports a change in CustomField.externalId from "%s" to "%s"', async (before, after) => {
        const definition = (value: string) => field + (value ? `<externalId>${value}</externalId>` : '');
        baseline({
            'objects/Account/Account.object-meta.xml': '<CustomObject><label>Account</label></CustomObject>',
            'objects/Account/fields/Test__c.field-meta.xml': `<CustomField>${definition(before)}</CustomField>`,
        });
        live({ 'objects/Account.object': `<CustomObject ${namespace}><fields>${definition(after)}</fields></CustomObject>` });
        const report = await detectDrift(org, { ...options, showDiff: true });
        const sign = before === 'true' ? '-' : '+';
        expect(report.findings[0]).toMatchObject({
            status: 'modified', diffs: [{ patch: expect.stringContaining(`${sign}  <externalId>true</externalId>`) }],
        });
    }
);

describe('CustomField defaults in drift reports', () => {
    function setup(object: string, packaged: string, retrieved: string) {
        baseline({
            [`objects/${object}/${object}.object-meta.xml`]: '<CustomObject><label>Example</label></CustomObject>',
            [`objects/${object}/fields/Test__c.field-meta.xml`]: `<CustomField ${namespace}>${field}${packaged}</CustomField>`,
        });
        live({ [`objects/${object}.object`]: `<CustomObject ${namespace}><fields>${field}${retrieved}</fields></CustomObject>` });
    }

    const disabled = (...names: string[]) => names.map(name => `<${name}>false</${name}>`).join('');
    const external = ['isFilteringDisabled', 'isNameField', 'isSortingDisabled'];
    const combinations = [
        ['trackHistory', 'trackTrending'], ['required', 'trackTrending', 'unique'],
        ['trackTrending'], ['trackHistory'], [...external, 'required', 'unique'],
        ['required', 'trackTrending'], ['trackTrending', 'unique'], ['trackFeedHistory'],
        ['unique'], ['trackFeedHistory', 'trackHistory'], [...external, 'required'], ['caseSensitive'],
    ];

    it.each(combinations.map(flags => ({ flags })))('ignores omitted false values for $flags', async ({ flags }) => {
        const object = flags.includes('isNameField') ? 'ns__Orders__x' : 'Opportunity';
        const before = disabled(...flags.slice(1));
        const after = disabled(flags[0]);
        for (const [installedXml, orgXml] of [[before, after], [after, before]]) {
            setup(object, installedXml, orgXml);
            expect(await detectDrift(org, { ...options, showDiff: true })).toMatchObject({
                complete: true, drift: false, findings: [], summary: { unchanged: 1 },
            });
        }
    });

    it.each([...new Set(combinations.flat())])('retains true changes for %s in the patch', async flag => {
        const object = external.includes(flag) ? 'Orders__x' : 'Account';
        const enabled = `<${flag}>true</${flag}>`;
        for (const [before, after, sign] of [[disabled(flag), enabled, '+'], [enabled, '', '-']]) {
            setup(object, before, after);
            const report = await detectDrift(org, { ...options, showDiff: true });
            expect(report.findings[0]).toMatchObject({
                status: 'modified', diffs: [{ patch: expect.stringContaining(`${sign}  ${enabled}`) }],
            });
        }
    });

    it('limits platform event normalization to the three additional false flags', async () => {
        setup('ns__Purchase__e', '', disabled(...external));
        expect((await detectDrift(org, options)).drift).toBe(false);
        expect((await detectDrift(org, { ...options, strict: true })).drift).toBe(true);
        setup('Purchase__e', disabled(...external), '<isNameField>true</isNameField>');
        const result = await detectDrift(org, { ...options, showDiff: true });
        expect(result.findings[0].diffs[0]).toMatchObject({ patch: expect.stringContaining('+  <isNameField>true') });
    });

    it('preserves external flags on ordinary objects and unrelated or nested false values', async () => {
        setup('Orders__c', disabled(...external, 'required', 'defaultValue') +
            '<valueSet><restricted>false</restricted></valueSet>', '');
        const report = await detectDrift(org, { ...options, showDiff: true });
        const diff = report.findings[0].diffs[0];
        if (!('patch' in diff)) throw new Error(diff.omitted);
        for (const flag of [...external, 'defaultValue', 'restricted']) expect(diff.patch).toContain(disabled(flag));
        expect(diff.patch).not.toContain('<required>');
    });

    it('shows explicit defaults on both sides with --strict --show-diff', async () => {
        setup('Orders__x', disabled('externalId', 'trackTrending', 'isNameField'), disabled('trackHistory', 'deprecated'));
        jest.spyOn(Org, 'create').mockResolvedValue(org);
        const report = await runDriftCommand('uat', { strict: true, 'show-diff': true });
        const diff = report.findings[0].diffs[0];
        if (!('patch' in diff)) throw new Error(diff.omitted);
        for (const flag of ['externalId', 'trackTrending', 'isNameField']) expect(diff.patch).toContain('-  ' + disabled(flag));
        for (const flag of ['trackHistory', 'deprecated']) expect(diff.patch).toContain('+  ' + disabled(flag));
        expect((await runDriftCommand('uat')).drift).toBe(false);
    });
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

it('continues past a missing installed alias folder and preserves drift and the incomplete exit code', async () => {
    query.mockResolvedValue({ done: true, records: [installed, { ...installed, Name: 'other' }] });
    baseline({ 'main/uat/classes/Hello.cls': classes['classes/Hello.cls'], 'main/uat/classes/Hello.cls-meta.xml': apex },
        {}, { aliasfy: true });
    baseline(classes, {}, {}, 'other');
    live({ ...classes, 'classes/Hello.cls': 'public class Hello { String changed; }' });
    jest.spyOn(Org, 'create').mockResolvedValue(org);
    await expect(runDriftCommand('efh-prod')).rejects.toThrow('Cannot select the installed alias folder');
    expect(retrieve).not.toHaveBeenCalled();
    const initial = process.exitCode;
    try {
        process.exitCode = 0;
        const report = await runDriftCommand('efh-prod', { 'ignore-errors': true, 'fail-on-drift': true });
        expect(process.exitCode).toBe(1);
        expect(report).toMatchObject({
            complete: false, drift: true, summary: { modified: 1, unverified: 0 },
            packages: [
                { name: 'core', version: '1.0.0.1', status: 'unverified', error: expect.stringContaining('alias: efh-prod') },
                { name: 'other', components: 1 },
            ],
            findings: [{ package: 'other', status: 'modified', fullName: 'Hello' }],
        });
        expect(report.warnings[0]).toContain(report.packages[0].error);
    } finally {
        process.exitCode = initial;
    }
});

it('keeps package errors when no baseline succeeds and avoids inventory false positives', async () => {
    const report = await detectDrift(org, { ...options, ignoreErrors: true, includeUnexpected: true });
    expect(report).toMatchObject({
        complete: false, drift: false, findings: [],
        packages: [{ name: 'core', status: 'unverified', error: expect.stringContaining('Missing installed artifact') }],
    });
    expect(report.warnings).toContainEqual(expect.stringContaining('Skipped unexpected metadata inventory'));
    expect(list).not.toHaveBeenCalled();
    expect(retrieve).not.toHaveBeenCalled();
    query.mockResolvedValue({ done: false, records: [installed] });
    await expect(detectDrift(org, { ...options, ignoreErrors: true })).rejects.toThrow('query was incomplete');
});

it('isolates failed Salesforce retrieves from other packages with --ignore-errors', async () => {
    query.mockResolvedValue({ done: true, records: [installed, { ...installed, Name: 'other' }] });
    baseline({ 'classes/First.cls': 'public class First {}', 'classes/First.cls-meta.xml': apex });
    baseline(classes, {}, {}, 'other');
    live(classes);
    checkStatus.mockResolvedValueOnce({ done: true, success: false, status: 'Failed', id: 'retrieve-id' });
    const report = await detectDrift(org, { ...options, ignoreErrors: true });
    expect(retrieve).toHaveBeenCalledTimes(2);
    expect(report.packages[0]).toMatchObject({ status: 'unverified', error: expect.stringContaining('did not succeed') });
    expect(report).toMatchObject({ complete: false, drift: false, findings: [], summary: { unchanged: 1 } });
});

it('preserves both healthy packages when a download fails and keeps npm credentials out of the report', async () => {
    query.mockResolvedValue({ done: true, records: [installed, { ...installed, Name: 'missing' }, { ...installed, Name: 'other' }] });
    const other = { 'classes/Other.cls': 'public class Other {}', 'classes/Other.cls-meta.xml': apex };
    baseline(classes);
    baseline(other, {}, {}, 'other');
    live({ ...classes, ...other });
    jest.spyOn(childProcess, 'execFileSync').mockImplementation(() => { throw new Error('npm token: secret'); });
    const report = await detectDrift(org, { ...options, scope: 'example', ignoreErrors: true, includeUnexpected: true });
    expect(report).toMatchObject({ complete: false, drift: false, summary: { unchanged: 2 } });
    expect(report.packages[1]).toMatchObject({ status: 'unverified', error: expect.stringContaining('Cannot fetch @example/missing') });
    expect(JSON.stringify(report)).not.toContain('secret');
    expect(list).not.toHaveBeenCalled();
});

it('excludes packages before npm access and allows a complete check of the remaining selection', async () => {
    query.mockResolvedValue({ done: true, records: [installed, { ...installed, Name: 'other' }] });
    baseline(classes);
    live(classes);
    jest.spyOn(Org, 'create').mockResolvedValue(org);
    const npm = jest.spyOn(childProcess, 'execFileSync').mockImplementation(() => { throw new Error('unexpected download'); });
    const report = await runDriftCommand('uat', {
        packages: ['core', 'other'], 'exclude-packages': ['other', 'absent'], scope: 'example',
    });
    expect(npm).not.toHaveBeenCalled();
    expect(report).toMatchObject({ complete: true, drift: false, packages: [{ name: 'core' }], summary: { unchanged: 1 } });
    await expect(detectDrift(org, { ...options, excludePackages: ['core', 'other'], ignoreErrors: true }))
        .rejects.toThrow('No installed packages remain');
    await expect(detectDrift(org, { ...options, excludePackages: ['other'], includeUnexpected: true }))
        .rejects.toThrow('all installed packages');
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
    await expect(detectDrift(org, { ...options, ignoreErrors: true })).rejects.toThrow('Ambiguous baseline for ApexClass:Hello');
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

describe('multi-org drift', () => {
    const initial = process.exitCode;
    afterEach(() => { process.exitCode = initial; });

    async function compare(targetorg: string[], extraFlags = {}, log?: jest.Mock) {
        const command: Drift = Object.assign(Object.create(Drift.prototype), {
            parse: async () => ({ flags: { artifactdir: dir, targetorg, waittime: 1, 'fail-on-drift': true, ...extraFlags } }),
            jsonEnabled: () => !log, log,
        });
        const result = await command.run();
        if (!('matrix' in result)) throw new Error('Expected a comparison');
        return result;
    }

    it('uses each target alias, preserves patches, and distinguishes unchanged from outside the baseline', async () => {
        baseline({
            'main/one/classes/Hello.cls': 'public class Hello { String changed; }',
            'main/one/classes/Hello.cls-meta.xml': apex,
            'main/two/classes/Hello.cls': classes['classes/Hello.cls'],
            'main/two/classes/Hello.cls-meta.xml': apex,
            'main/three/classes/Other.cls': 'public class Other {}',
            'main/three/classes/Other.cls-meta.xml': apex,
        }, {}, { aliasfy: true });
        live({ ...classes, 'classes/Other.cls': 'public class Other {}', 'classes/Other.cls-meta.xml': apex });
        jest.spyOn(Org, 'create').mockResolvedValue(org);
        const log = jest.fn();
        const result = await compare(['one', 'two', 'three'], { 'show-diff': true }, log);
        expect(result.matrix).toEqual([{ type: 'ApexClass', fullName: 'Hello',
            statuses: { one: 'modified', two: 'unchanged', three: 'outside-baseline' } }]);
        expect(result.orgs[0].report.findings[0].diffs[0]).toHaveProperty('patch');
        expect(result.orgs[1].report.packages[0].folder).toBe(path.join('main', 'two'));
        expect(log.mock.calls[0][0]).toContain('outside-baseline');
        expect(result.complete).toBe(true);
        expect(process.exitCode).toBe(2);
    });

    it('continues past failed authorization and incomplete package checks without reporting a match', async () => {
        baseline(classes);
        live({ ...classes, 'classes/Hello.cls': 'public class Hello { String changed; }' });
        jest.spyOn(Org, 'create').mockRejectedValueOnce(new Error('authorization failed')).mockResolvedValue(org);
        query.mockResolvedValueOnce({ records: [{ ...installed, Version__c: '9.0.0.9' }], done: true });
        const result = await compare(['bad', 'older', 'ready'], { 'ignore-errors': true });
        expect(result.orgs[0].error).toBe('authorization failed');
        expect(result.orgs[1].report.packages[0].status).toBe('unverified');
        expect(result.matrix[0].statuses).toEqual({ bad: 'unverified', older: 'unverified', ready: 'modified' });
        expect(result).toMatchObject({ complete: false, drift: true });
        expect(process.exitCode).toBe(1);
    });

    it('returns an empty matrix when all checked metadata matches', async () => {
        baseline(classes);
        live(classes);
        jest.spyOn(Org, 'create').mockResolvedValue(org);
        process.exitCode = 0;
        expect(await compare(['one', 'two'])).toMatchObject({ complete: true, drift: false, matrix: [] });
        expect(process.exitCode).toBe(0);
    });

    it('rejects duplicate aliases and ambiguous folder overrides before connecting', async () => {
        const create = jest.spyOn(Org, 'create');
        await expect(compare(['one', 'one'])).rejects.toThrow('only once');
        await expect(compare(['one', 'two'], { alias: 'prod' })).rejects.toThrow('--alias');
        expect(create).not.toHaveBeenCalled();
    });
});

describe('terminal newlines in non-Apex source', () => {
    it('ignores only final line breaks in LWC text files and retains them in strict mode', async () => {
        const bundle = {
            'lwc/example/example.js-meta.xml': `<LightningComponentBundle ${namespace}><apiVersion>64.0</apiVersion></LightningComponentBundle>`,
            'lwc/example/example.js': 'export default class Example {}',
            'lwc/example/example.html': '<template>Text</template>',
            'lwc/example/example.css': 'div { color: red; }',
        };
        baseline(Object.fromEntries(Object.entries(bundle).map(([name, text]) => [name, text + '\r\n\r\n'])));
        live(bundle);
        expect((await detectDrift(org, options)).drift).toBe(false);
        const strict = await detectDrift(org, { ...options, strict: true, showDiff: true });
        expect(strict.findings[0].files).toEqual(['example.css', 'example.html', 'example.js']);
        expect(strict.findings[0].diffs[0]).toMatchObject({ patch: expect.stringContaining('No newline at end of file') });
        live({ ...bundle, 'lwc/example/example.js': bundle['lwc/example/example.js'] + ' ' });
        const changed = await detectDrift(org, { ...options, showDiff: true });
        expect(changed.findings[0].files).toEqual(['example.js']);
        expect(JSON.stringify(changed.findings)).not.toContain('No newline at end of file');
    });

    it.each([['pages', 'page', 'ApexPage'], ['components', 'component', 'ApexComponent']])(
        'handles %s with and without terminal line breaks', async (folder, ext, type) => {
            const file = `${folder}/Demo.${ext}`;
            const meta = `<${type} ${namespace}><apiVersion>64.0</apiVersion></${type}>`;
            baseline({ [file]: '<div/>', [file + '-meta.xml']: meta });
            live({ [file]: '<div/>\n', [file + '-meta.xml']: meta });
            expect((await detectDrift(org, options)).summary.unchanged).toBe(1);
            expect((await detectDrift(org, { ...options, strict: true })).drift).toBe(true);
        });
});

describe('metadata defaults in drift reports', () => {
    it.each([
        ['Flow', 'flows/Demo.flow', 'areMetricsLoggedToDataCloud'],
        ['PermissionSet', 'permissionsets/Demo.permissionset', 'hasActivationRequired'],
    ])('ignores only the explicit false default at the root of %s', async (type, file, flag) => {
        const xml = (extra: string) => `<${type} ${namespace}><label>Demo</label>${extra}</${type}>`;
        baseline({ [file + '-meta.xml']: xml('') });
        live({ [file]: xml(`<${flag}>false</${flag}>`) });
        expect((await detectDrift(org, options)).drift).toBe(false);
        expect((await detectDrift(org, { ...options, strict: true })).drift).toBe(true);
        live({ [file]: xml(`<${flag}>true</${flag}>`) });
        expect((await detectDrift(org, options)).drift).toBe(true);
        live({ [file]: xml(`<other><${flag}>false</${flag}></other>`) });
        expect((await detectDrift(org, options)).drift).toBe(true);
    });

    it.each([['Account'], ['Account', 'Contact']].map(names => ({ names })))(
        'retains actual access changes for $names while ignoring viewAllFields=false', async ({ names }) => {
            const xml = (extra: string) => `<PermissionSet ${namespace}>${names.map(name =>
                `<objectPermissions><object>${name}</object>${extra}</objectPermissions>`).join('')}</PermissionSet>`;
            const disabled = '<viewAllFields>false</viewAllFields>';
            baseline({ 'permissionsets/Demo.permissionset-meta.xml': xml(disabled) });
            const check = (extra: string, strict = false) => {
                live({ 'permissionsets/Demo.permissionset': xml(extra) });
                return detectDrift(org, { ...options, strict, showDiff: true });
            };
            expect((await check('')).drift).toBe(false);
            expect((await check('', true)).drift).toBe(true);
            expect((await check('<viewAllFields>true</viewAllFields>')).drift).toBe(true);
            const changed = await check('<viewAllRecords>false</viewAllRecords>');
            expect(changed.findings[0].diffs[0]).toMatchObject({ patch: expect.stringContaining('viewAllRecords') });
            expect(JSON.stringify(changed.findings)).not.toContain('viewAllFields');
        });
});

it('normalizes only Active on ApexClass metadata and preserves API version patches', async () => {
    const omitted = apex.replace('<status>Active</status>', '');
    baseline({ ...classes, 'classes/Hello.cls-meta.xml': omitted });
    live(classes);
    expect((await detectDrift(org, options)).drift).toBe(false);
    expect((await detectDrift(org, { ...options, strict: true })).drift).toBe(true);
    live({ ...classes, 'classes/Hello.cls-meta.xml': apex.replace('Active', 'Deleted') });
    expect((await detectDrift(org, options)).drift).toBe(true);
    live({ ...classes, 'classes/Hello.cls-meta.xml': apex.replace('64.0', '63.0') });
    const report = await detectDrift(org, { ...options, showDiff: true });
    expect(report.findings[0].diffs[0]).toMatchObject({ patch: expect.stringContaining('+  <apiVersion>63.0') });
    expect(JSON.stringify(report.findings)).not.toContain('<status>');
});

it('keeps ApexTrigger status changes visible', async () => {
    const trigger = 'trigger Demo on Account (after insert) {}';
    const meta = apex.replace(/ApexClass/g, 'ApexTrigger');
    baseline({ 'triggers/Demo.trigger': trigger, 'triggers/Demo.trigger-meta.xml': meta.replace('<status>Active</status>', '') });
    live({ 'triggers/Demo.trigger': trigger, 'triggers/Demo.trigger-meta.xml': meta });
    expect((await detectDrift(org, options)).drift).toBe(true);
});

describe('Flow screen layout in drift reports', () => {
    const alignment = '<verticalAlignment><stringValue>top</stringValue></verticalAlignment>';
    const width = '<width><stringValue>12</stringValue></width>';
    const style = `<styleProperties>
        ${width}
        ${alignment}
    </styleProperties>`;
    function setup(before: string, after: string) {
        const flow = (contents: string) => `<Flow ${namespace}><label>Demo</label>${contents}</Flow>`;
        baseline({ 'flows/Demo.flow-meta.xml': flow(before) });
        live({ 'flows/Demo.flow': flow(after) });
    }
    function screen(layout: string) {
        return `<screens><name>Main</name>
            <fields><name>First</name>${layout}</fields>
            <fields><name>Section</name><fields><name>Nested</name>${layout}</fields></fields>
        </screens>`;
    }

    it('normalizes an exact top/12 layout on repeated and nested screen fields', async () => {
        setup(screen(''), screen(style));
        expect((await detectDrift(org, options)).drift).toBe(false);
        const strict = await detectDrift(org, { ...options, strict: true, showDiff: true });
        expect(strict.findings[0].diffs[0]).toMatchObject({ patch: expect.stringContaining('<styleProperties>') });
    });

    it.each([
        style.replace('top', 'middle'), style.replace('12', '6'), style.replace(width, ''),
        style.replace(width, width + '<styleSettings><name>Color</name></styleSettings>'),
        style.replace(/stringValue/g, 'elementReference'), style.replace('<width>', '<width custom="true">'),
    ])('preserves non-default styles %#', async layout => {
        setup(screen(''), screen(layout));
        expect((await detectDrift(org, options)).drift).toBe(true);
    });

    it('preserves identical-looking styles outside screen fields', async () => {
        setup('<screens><name>Main</name></screens>', `<screens><name>Main</name>${style}</screens>`);
        expect((await detectDrift(org, options)).drift).toBe(true);
    });
});

describe('named Flow definitions', () => {
    function setup(before: string, after: string) {
        const flow = (body: string) => `<Flow ${namespace}><label>Demo</label>${body}</Flow>`;
        baseline({ 'flows/Demo.flow-meta.xml': flow(before) });
        live({ 'flows/Demo.flow': flow(after) });
    }

    it.each(['variables', 'formulas', 'constants', 'actionCalls', 'assignments', 'recordLookups'])(
        'matches whole top-level %s entries by name', async tag => {
            const node = (name: string, label: string) => `<${tag}><name>${name}</name><label>${label}</label></${tag}>`;
            const a = node('A', 'First');
            const b = node('B', 'Second');
            setup(a + b, b + a);
            expect((await detectDrift(org, options)).drift).toBe(false);
            expect((await detectDrift(org, { ...options, strict: true })).drift).toBe(true);
            // The same names and values associated with different definitions must still differ.
            setup(a + b, node('B', 'First') + node('A', 'Second'));
            expect((await detectDrift(org, options)).drift).toBe(true);
        });

    it('isolates a connector change when action calls also move', async () => {
        const action = (name: string, next: string) => `<actionCalls><name>${name}</name>
            <connector><targetReference>${next}</targetReference></connector></actionCalls>`;
        setup(action('B', 'C') + action('A', 'B'), action('A', 'B') + action('B', 'D'));
        const report = await detectDrift(org, { ...options, showDiff: true });
        const diff = report.findings[0].diffs[0];
        if (!('patch' in diff)) throw new Error(diff.omitted);
        expect(diff.patch).toContain('<targetReference>D</targetReference>');
        expect(diff.patch).not.toMatch(/^[+-]\s*<name>/m);
    });

    it.each([
        ['screens', 'fields'], ['assignments', 'assignmentItems'], ['choices', 'choiceText'], ['other', 'variables'],
    ])('preserves order in %s.%s', async (parent, child) => {
        const node = (name: string) => `<${child}><name>${name}</name></${child}>`;
        const group = (a: string, b: string) => `<${parent}><name>Group</name>${node(a)}${node(b)}</${parent}>`;
        setup(group('B', 'A'), group('A', 'B'));
        expect((await detectDrift(org, options)).drift).toBe(true);
    });

    it.each(['', '<name>A</name>'])('keeps unsortable collections in source order (%s)', async ambiguous => {
        const a = '<variables><name>A</name></variables>';
        const b = '<variables><name>B</name></variables>';
        const other = `<variables>${ambiguous}<dataType>String</dataType></variables>`;
        setup(b + a + other, a + b + other);
        expect((await detectDrift(org, options)).drift).toBe(true);
    });
});

describe('relationship field defaults in drift reports', () => {
    const setNull = '<deleteConstraint>SetNull</deleteConstraint>';
    const requireWrite = '<writeRequiresMasterRead>false</writeRequiresMasterRead>';
    function setup(type: string, before: string, after: string) {
        const definition = `<fullName>Parent__c</fullName><type>${type}</type><referenceTo>Account</referenceTo>`;
        baseline({
            'objects/Child__c/Child__c.object-meta.xml': '<CustomObject><label>Child</label></CustomObject>',
            'objects/Child__c/fields/Parent__c.field-meta.xml': `<CustomField>${definition}${before}</CustomField>`,
        });
        live({ 'objects/Child__c.object': `<CustomObject ${namespace}><fields>${definition}${after}</fields></CustomObject>` });
    }

    it.each([['Lookup', setNull], ['MasterDetail', requireWrite]])('ignores the documented %s default', async (type, xml) => {
        for (const [before, after] of [['', xml], [xml, '']]) {
            setup(type, before, after);
            expect((await detectDrift(org, options)).drift).toBe(false);
            expect((await detectDrift(org, { ...options, strict: true })).drift).toBe(true);
        }
    });

    it.each([
        ['Lookup', setNull, '<deleteConstraint>Restrict</deleteConstraint>'],
        ['Lookup', '', '<deleteConstraint>Cascade</deleteConstraint>'],
        ['Lookup', '<required>true</required>', '<required>true</required>' + setNull],
        ['Lookup', '', requireWrite],
        ['MasterDetail', '', setNull],
        ['MasterDetail', requireWrite, '<writeRequiresMasterRead>true</writeRequiresMasterRead>'],
        ['MasterDetail', '<relationshipOrder>0</relationshipOrder>', '<relationshipOrder>1</relationshipOrder>'],
    ])('preserves relationship changes %#', async (type, before, after) => {
        setup(type, before, after);
        expect((await detectDrift(org, options)).drift).toBe(true);
    });

    it('does not infer primary parent order from a single field', async () => {
        setup('MasterDetail', '', '<relationshipOrder>0</relationshipOrder>' + requireWrite);
        const report = await detectDrift(org, { ...options, showDiff: true });
        expect(report.findings[0].diffs[0]).toMatchObject({ patch: expect.stringContaining('+  <relationshipOrder>0') });
        expect(JSON.stringify(report.findings)).not.toContain('writeRequiresMasterRead');
    });
});

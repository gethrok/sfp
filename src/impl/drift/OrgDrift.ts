import { pollTransfer, retryRead } from '../../core/utils/NetworkRetry';
import { Org } from '@salesforce/core';
import { ComponentSet } from '@salesforce/source-deploy-retrieve';
import { Duration } from '@salesforce/kit';
import fs from 'fs-extra';
import groupBy from 'lodash/groupBy';
import os from 'node:os';
import path from 'node:path';
import { changedFiles, fileDiff, FileDiff, key, Member, snapshots, supportedTypes } from './Components';
import { BaselineOptions, BaselinePackage, Expected, installedBaseline, markUnverified } from './InstalledBaseline';

export interface DriftOptions extends BaselineOptions {
    waitMinutes: number;
    showDiff?: boolean;
}

export interface Finding extends Member {
    status: 'modified' | 'missing' | 'unexpected' | 'unverified';
    package?: string;
    files?: string[];
    diffs?: FileDiff[];
}

export interface DriftReport {
    baseline: 'installed';
    packages: BaselinePackage[];
    types: string[];
    summary: Record<Finding['status'] | 'unchanged', number>;
    findings: Finding[];
    warnings: string[];
    complete: boolean;
    drift: boolean;
}

async function compareBatch(org: Org, batch: Expected[], output: string, options: DriftOptions, report: DriftReport) {
    // Use member names only. Passing source-backed members could merge a retrieve into the baseline.
    const request = new ComponentSet(batch.map(({ type, fullName }) => ({ type, fullName })));
    const retrieve = await request.retrieve({
        usernameOrConnection: org.getConnection(), output, merge: false, suppressEvents: true,
    });
    const result = await pollTransfer(retrieve, Duration.minutes(options.waitMinutes));
    if (!result.response.done || !result.response.success) {
        throw new Error(`Salesforce metadata retrieval ${result.response.id} did not succeed (${result.response.status}).`);
    }

    const actual = snapshots(result.components, report.types, options.strict);
    const missing = new Set<string>();
    for (const message of [result.response.messages ?? []].flat()) {
        const match = /(?:Entity|component) of type '([^']+)' named '([^']+)' (?:cannot be found|was not found|does not exist)/i.exec(message.problem);
        const id = match && key({ type: match[1], fullName: match[2] });
        if (id && batch.some(item => key(item) === id) && !actual.has(id)) missing.add(id);
        else report.warnings.push(message.problem);
    }

    for (const expected of batch) {
        const { type, fullName } = expected;
        const member = { type, fullName, package: expected.package };
        const retrieved = actual.get(key(expected));
        if (!retrieved) {
            // Access errors and implicit omissions are not evidence of deletion.
            const status = missing.has(key(expected)) ? 'missing' : 'unverified';
            report.findings.push({ ...member, status });
        } else {
            const files = changedFiles(expected, retrieved);
            if (files.length) {
                const finding: Finding = { ...member, status: 'modified', files };
                if (options.showDiff) finding.diffs = files.map(file => fileDiff(expected, retrieved, file));
                report.findings.push(finding);
            } else report.summary.unchanged++;
        }
    }
}

async function compareMembers(org: Org, members: Expected[], temp: string, options: DriftOptions, report: DriftReport) {
    for (let i = 0; i < members.length; i += 500) {
        const output = fs.mkdtempSync(path.join(temp, 'retrieve-'));
        await compareBatch(org, members.slice(i, i + 500), output, options, report);
    }
}

async function comparePackages(org: Org, members: Expected[], temp: string, options: DriftOptions, report: DriftReport) {
    const groups = groupBy(members, 'package');
    for (const pkg of report.packages) {
        if (!pkg.components) continue;
        // Publish findings only once every batch for this package has succeeded.
        const partial: DriftReport = { ...report, findings: [], warnings: [], summary: { ...report.summary, unchanged: 0 } };
        try {
            await compareMembers(org, groups[pkg.name], temp, options, partial);
        } catch (error) {
            markUnverified(pkg, error);
            continue;
        }
        report.findings.push(...partial.findings);
        report.warnings.push(...partial.warnings);
        report.summary.unchanged += partial.summary.unchanged;
    }
}

async function findUnexpected(org: Org, expected: Map<string, Expected>, report: DriftReport) {
    const seen = new Set(expected.keys());
    for (const type of report.types) {
        const listed = await retryRead(() => org.getConnection().metadata.list({ type }));
        for (const item of listed) {
            if (item.namespacePrefix || (item.manageableState && item.manageableState !== 'unmanaged')) continue;
            const member = { type, fullName: item.fullName };
            if (!member.fullName || seen.has(key(member))) continue;
            seen.add(key(member));
            report.findings.push({ ...member, status: 'unexpected' });
        }
    }
}

export async function detectDrift(org: Org, options: DriftOptions, owners?: Map<string, string>): Promise<DriftReport> {
    const unsupported = options.types.filter(type => !supportedTypes.includes(type));
    if (unsupported.length) throw new Error(`Unsupported metadata type: ${unsupported.join(', ')}. Choose from ${supportedTypes.join(', ')}.`);
    if (options.includeUnexpected && (options.packages?.length || options.excludePackages?.length)) {
        throw new Error('Checking for unexpected metadata requires all installed packages. Remove --packages and --exclude-packages.');
    }
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sfp-drift-'));
    try {
        const { expected, packages } = await installedBaseline(org, options, temp);
        if (owners) for (const [id, member] of expected) owners.set(id, member.package);
        const members = [...expected.values()];
        const report: DriftReport = {
            baseline: 'installed', packages,
            types: [...new Set(options.includeUnexpected ? options.types : members.map(item => item.type))].sort(),
            summary: { unchanged: 0, modified: 0, missing: 0, unexpected: 0, unverified: 0 },
            findings: [], warnings: [], complete: true, drift: false,
        };
        if (options.ignoreErrors) {
            await comparePackages(org, members, temp, options, report);
        } else {
            await compareMembers(org, members, temp, options, report);
        }
        const unverified = packages.filter(pkg => pkg.status === 'unverified');
        for (const pkg of unverified) {
            const id = `${pkg.name}@${pkg.version}`;
            report.warnings.push(pkg.error.includes(id) ? pkg.error : `${id}: ${pkg.error}`);
        }
        if (options.includeUnexpected) {
            if (unverified.length) report.warnings.push('Skipped unexpected metadata inventory because some packages are unverified.');
            else await findUnexpected(org, expected, report);
        }
        report.findings.sort((a, b) => key(a).localeCompare(key(b)));
        for (const finding of report.findings) report.summary[finding.status]++;
        report.complete = report.summary.unverified === 0 && !report.warnings.length;
        report.drift = report.summary.modified + report.summary.missing + report.summary.unexpected > 0;
        return report;
    } finally {
        fs.removeSync(temp);
    }
}

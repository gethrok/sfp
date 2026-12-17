import { Org } from '@salesforce/core';
import { ComponentSet } from '@salesforce/source-deploy-retrieve';
import { Duration } from '@salesforce/kit';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { changedFiles, key, Member, snapshots, supportedTypes } from './Components';
import { BaselineOptions, BaselinePackage, Expected, installedBaseline } from './InstalledBaseline';

export interface DriftOptions extends BaselineOptions {
    waitMinutes: number;
}

export interface Finding extends Member {
    status: 'modified' | 'missing' | 'unexpected' | 'unverified';
    package?: string;
    files?: string[];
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

async function compareBatch(org: Org, batch: Expected[], output: string, waitMinutes: number, report: DriftReport) {
    // Use member names only. Passing source-backed members could merge a retrieve into the baseline.
    const request = new ComponentSet(batch.map(({ type, fullName }) => ({ type, fullName })));
    const retrieve = await request.retrieve({
        usernameOrConnection: org.getConnection(), output, merge: false, suppressEvents: true,
    });
    const result = await retrieve.pollStatus({ timeout: Duration.minutes(waitMinutes) });
    if (!result.response.done || !result.response.success) {
        throw new Error(`Salesforce metadata retrieval ${result.response.id} did not succeed (${result.response.status}).`);
    }

    const actual = snapshots(result.components, report.types);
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
            if (files.length) report.findings.push({ ...member, status: 'modified', files });
            else report.summary.unchanged++;
        }
    }
}

async function findUnexpected(org: Org, expected: Map<string, Expected>, report: DriftReport) {
    const seen = new Set(expected.keys());
    for (const type of report.types) {
        const listed = await org.getConnection().metadata.list({ type });
        for (const item of listed) {
            if (item.namespacePrefix || (item.manageableState && item.manageableState !== 'unmanaged')) continue;
            const member = { type, fullName: item.fullName };
            if (!member.fullName || seen.has(key(member))) continue;
            seen.add(key(member));
            report.findings.push({ ...member, status: 'unexpected' });
        }
    }
}

export async function detectDrift(org: Org, options: DriftOptions): Promise<DriftReport> {
    const unsupported = options.types.filter(type => !supportedTypes.includes(type));
    if (unsupported.length) throw new Error(`Unsupported metadata type: ${unsupported.join(', ')}. Choose from ${supportedTypes.join(', ')}.`);
    if (options.includeUnexpected && options.packages?.length) {
        throw new Error('Checking for unexpected metadata requires all installed packages. Remove --packages.');
    }
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'sfp-drift-'));
    try {
        const { expected, packages } = await installedBaseline(org, options, temp);
        const members = [...expected.values()];
        const report: DriftReport = {
            baseline: 'installed', packages,
            types: [...new Set(options.includeUnexpected ? options.types : members.map(item => item.type))].sort(),
            summary: { unchanged: 0, modified: 0, missing: 0, unexpected: 0, unverified: 0 },
            findings: [], warnings: [], complete: true, drift: false,
        };
        for (let i = 0; i < members.length; i += 500) {
            const output = fs.mkdtempSync(path.join(temp, 'retrieve-'));
            await compareBatch(org, members.slice(i, i + 500), output, options.waitMinutes, report);
        }
        if (options.includeUnexpected) await findUnexpected(org, expected, report);
        report.findings.sort((a, b) => key(a).localeCompare(key(b)));
        for (const finding of report.findings) report.summary[finding.status]++;
        report.complete = report.summary.unverified === 0 && !report.warnings.length;
        report.drift = report.summary.modified + report.summary.missing + report.summary.unexpected > 0;
        return report;
    } finally {
        fs.removeSync(temp);
    }
}

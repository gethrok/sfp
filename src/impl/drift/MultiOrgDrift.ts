import { Org } from '@salesforce/core';
import { key, Member } from './Components';
import { detectDrift, DriftOptions, DriftReport, Finding } from './OrgDrift';

interface OrgResult {
    target: string;
    report?: DriftReport;
    error?: string;
}

type Cell = Finding['status'] | 'unchanged' | 'outside-baseline';

export interface MultiOrgReport {
    baseline: 'installed';
    orgs: OrgResult[];
    matrix: (Member & { statuses: Record<string, Cell> })[];
    complete: boolean;
    drift: boolean;
}

export async function checkTarget(target: string, options: DriftOptions, owners?: Map<string, string>) {
    const org = await Org.create({ aliasOrUsername: target });
    // Preserve the caller's alias when the same username has several aliases.
    const alias = target.toLowerCase() === org.getUsername().toLowerCase() ? undefined : target;
    return detectDrift(org, { ...options, alias: options.alias ?? alias }, owners);
}

export async function compareOrgs(targets: string[], options: DriftOptions): Promise<MultiOrgReport> {
    if (options.alias) throw new Error('Use each org’s deployed alias as -o. --alias applies to a single org only.');
    if (new Set(targets.map(target => target.toLowerCase())).size !== targets.length) {
        throw new Error('Specify each target org only once.');
    }

    const orgs: OrgResult[] = [];
    const members = new Map<string, Member>();
    const columns = new Map<string, Map<string, Cell>>();
    // Keep only identifiers between scans. Each target has independent artifacts and retrieve limits.
    for (const target of targets) {
        const owners = new Map<string, string>();
        try {
            const report = await checkTarget(target, options, owners);
            const unverified = new Set(report.packages.filter(pkg => pkg.status === 'unverified').map(pkg => pkg.name));
            const statuses = new Map<string, Cell>();
            for (const [id, owner] of owners) {
                statuses.set(id, unverified.has(owner) ? 'unverified' : 'unchanged');
            }
            for (const finding of report.findings) {
                const id = key(finding);
                members.set(id, { type: finding.type, fullName: finding.fullName });
                statuses.set(id, finding.status);
            }
            columns.set(target, statuses);
            orgs.push({ target, report });
        } catch (error) {
            orgs.push({ target, error: error instanceof Error ? error.message : String(error) });
        }
    }

    const matrix = [...members.keys()].sort().map(id => ({
        ...members.get(id),
        statuses: Object.fromEntries(orgs.map(({ target, report }) => [
            target, columns.get(target)?.get(id) ?? (report?.complete ? 'outside-baseline' : 'unverified'),
        ])),
    }));
    return {
        baseline: 'installed', orgs, matrix,
        complete: orgs.every(org => org.report?.complete),
        drift: orgs.some(org => org.report?.drift),
    };
}

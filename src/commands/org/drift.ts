import { Command, Flags } from '@oclif/core';
import { Org } from '@salesforce/core';
import Table from 'cli-table';
import { stripVTControlCharacters } from 'node:util';
import { supportedTypes } from '../../impl/drift/Components';
import { detectDrift, DriftReport } from '../../impl/drift/OrgDrift';
import { ZERO_BORDER_TABLE } from '../../ui/TableConstants';

export default class Drift extends Command {
    public static description = 'Compare Salesforce metadata with the exact SFP artifacts recorded in the target org.';
    public static enableJsonFlag = true;
    public static examples = [
        'sfp org drift -o production --baseline installed --artifactdir artifacts',
        'sfp org drift -o uat --scope mycompany -p billing -t ApexClass,CustomField --json --fail-on-drift',
        'sfp org drift -o production --scope mycompany --ignore-errors --json',
        'sfp org drift -o production --scope mycompany -p billing --show-diff',
    ];
    public static flags = {
        targetorg: Flags.string({ char: 'o', aliases: ['targetusername', 'target-org', 'u'], required: true,
            description: 'Authorized Salesforce username or alias.' }),
        baseline: Flags.string({ options: ['installed'], default: 'installed', description: 'Use SFP installation records.' }),
        artifactdir: Flags.string({ char: 'd', default: 'artifacts', description: 'Directory containing SFP ZIPs or npm tarballs.' }),
        scope: Flags.string({ description: 'Fetch missing versions from this authenticated npm scope.' }),
        packages: Flags.string({ char: 'p', aliases: ['package'], multiple: true, delimiter: ',',
            description: 'Installed package names to compare (repeat or comma-separate).' }),
        'exclude-packages': Flags.string({ multiple: true, delimiter: ',',
            description: 'Installed package names to leave out of the comparison (repeat or comma-separate).' }),
        'ignore-errors': Flags.boolean({
            description: 'Continue after package errors. Unverified packages make the check incomplete (exit code 1).' }),
        types: Flags.string({ char: 't', multiple: true, delimiter: ',',
            description: `Metadata types to compare (repeat or comma-separate). Defaults to ${supportedTypes.join(', ')}.` }),
        alias: Flags.string({ description: 'Override the target org alias when selecting aliasfy folders.' }),
        waittime: Flags.integer({ default: 10, min: 1, description: 'Minutes to wait per metadata retrieval.' }),
        'include-unexpected': Flags.boolean({ description: 'List unmanaged org components outside the baseline for selected types.' }),
        strict: Flags.boolean({ description: 'Report differences between omitted CustomField flags and explicit false values.' }),
        'show-diff': Flags.boolean({ aliases: ['diff'],
            description: 'Include unified diffs from installed files to org files. May expose sensitive source and metadata.' }),
        'fail-on-drift': Flags.boolean({ description: 'Exit with code 2 on confirmed drift. Incomplete checks exit with code 1.' }),
    };

    public async run(): Promise<DriftReport> {
        const { flags } = await this.parse(Drift);
        const org = await Org.create({ aliasOrUsername: flags.targetorg });
        // A username can have several aliases. Preserve the one the caller chose.
        const targetAlias = flags.targetorg.toLowerCase() === org.getUsername().toLowerCase() ? undefined : flags.targetorg;
        const report = await detectDrift(org, {
            alias: flags.alias ?? targetAlias, artifactDir: flags.artifactdir, scope: flags.scope, packages: flags.packages,
            excludePackages: flags['exclude-packages'], ignoreErrors: flags['ignore-errors'],
            showDiff: flags['show-diff'], strict: flags.strict,
            types: flags.types ?? supportedTypes, includeUnexpected: flags['include-unexpected'], waitMinutes: flags.waittime,
        });
        if (!this.jsonEnabled()) this.printReport(flags.targetorg, report);
        if (!report.complete) process.exitCode = 1;
        else if (report.drift && flags['fail-on-drift']) process.exitCode = 2;
        return report;
    }

    protected toErrorJson(error: unknown) {
        return { error: { message: error instanceof Error ? error.message : String(error) } };
    }

    private printReport(target: string, report: DriftReport) {
        this.log(`Installed baseline for ${target}`);
        for (const pkg of report.packages) {
            const folder = pkg.folder ? ` (${pkg.folder})` : '';
            const result = pkg.status ?? (pkg.skipped ? 'Skipped: ' + pkg.skipped : pkg.components + ' components');
            this.log(`  ${pkg.name}@${pkg.version}${folder}  ${result}`);
        }
        if (report.findings.length) {
            const table = new Table({ head: ['Status', 'Package', 'Type', 'Component', 'Changed files'], chars: ZERO_BORDER_TABLE });
            for (const finding of report.findings) {
                table.push([finding.status, finding.package ?? '-', finding.type, finding.fullName, finding.files?.join(', ') ?? '']);
            }
            this.log(table.toString());
            for (const finding of report.findings) {
                if (!finding.diffs?.length) continue;
                this.log(`\n${finding.package} / ${finding.type} / ${finding.fullName}`);
                for (const diff of finding.diffs) {
                    this.log(stripVTControlCharacters('patch' in diff ? diff.patch : `${diff.file}: ${diff.omitted}`));
                }
            }
        }
        for (const warning of report.warnings) this.log(`Warning: ${warning}`);
        this.log('Components: ' + Object.entries(report.summary).map(([name, count]) => `${count} ${name}`).join(', '));
        if (!report.complete) this.log('Check incomplete. Review unverified packages, components and warnings.');
    }
}

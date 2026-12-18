import * as fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import SFPLogger, { LoggerLevel, VoidLogger } from '@flxbl-io/sfp-logger';
import ArtifactFetcher from '../../../src/core/artifacts/ArtifactFetcher';
import ArtifactGenerator from '../../../src/core/artifacts/generators/ArtifactGenerator';
import { RunAllTestsInPackageOptions, RunSpecifiedTestsOption } from '../../../src/core/apextest/TestOptions';
import TriggerApexTests from '../../../src/core/apextest/TriggerApexTests';
import GeneratePackageChangelog from '../../../src/core/changelog/GeneratePackageChangelog';
import { DeploymentType } from '../../../src/core/deployers/DeploymentExecutor';
import DeploySourceToOrgImpl from '../../../src/core/deployers/DeploySourceToOrgImpl';
import OrgDetailsFetcher, { OrgDetails } from '../../../src/core/org/OrgDetailsFetcher';
import SFPOrg from '../../../src/core/org/SFPOrg';
import PicklistAnalyzer from '../../../src/core/package/analyser/PicklistAnalyzer';
import SfpPackage from '../../../src/core/package/SfpPackage';
import PackageDiffImpl from '../../../src/core/package/diff/PackageDiffImpl';
import SfpPackageBuilder from '../../../src/core/package/SfpPackageBuilder';
import SfpPackageInstaller from '../../../src/core/package/SfpPackageInstaller';
import { SfpPackageInstallationOptions } from '../../../src/core/package/packageInstallers/InstallPackage';
import InstallSourcePackageImpl from '../../../src/core/package/packageInstallers/InstallSourcePackageImpl';
import InstallUnlockedPackageCollection from '../../../src/core/package/packageInstallers/InstallUnlockedPackageCollection';
import { PackageInstallationStatus } from '../../../src/core/package/packageInstallers/PackageInstallationResult';
import PermissionSetGroupUpdateAwaiter from '../../../src/core/permsets/PermissionSetGroupUpdateAwaiter';
import ProjectConfig from '../../../src/core/project/ProjectConfig';
import { PoolConfig } from '../../../src/core/scratchorg/pool/PoolConfig';
import DeployImpl, { DeploymentMode } from '../../../src/impl/deploy/DeployImpl';
import ImpactedPackagesResolver from '../../../src/impl/impact/ImpactedPackagesResolver';
import { installedBaseline } from '../../../src/impl/drift/InstalledBaseline';
import BuildImpl from '../../../src/impl/parallelBuilder/BuildImpl';
import PrepareImpl from '../../../src/impl/prepare/PrepareImpl';
import PrepareOrgJob from '../../../src/impl/prepare/PrepareOrgJob';
import { Stage } from '../../../src/impl/Stage';
import ValidateImpl, { ValidateAgainst, ValidationMode } from '../../../src/impl/validate/ValidateImpl';
import ProjectValidation from '../../../src/ProjectValidation';

class TestInstaller extends InstallSourcePackageImpl {
    async selectPackageDirectory(sfpPackage: SfpPackage): Promise<string> {
        this.packageDescriptor = ProjectConfig.getSFDXPackageDescriptor(sfpPackage.sourceDir, sfpPackage.packageName);
        await this.setPackageDirectoryForPackage();
        return this.packageDirectory;
    }

    async selectDeploymentTests(sfpPackage: SfpPackage): Promise<string> {
        await this.analyzeSelectedAlias(sfpPackage);
        const options = await this.generateDeploymentOptions('60', true, false, 'user@example.com', '63.0');
        return options.specifiedTests;
    }

    async analyzeSelectedAlias(sfpPackage: SfpPackage): Promise<SfpPackage> {
        await this.selectPackageDirectory(sfpPackage);
        await this['executePreDeployers']();
        return this.sfpPackage;
    }
}

describe('aliasfy merge mode', () => {
    const packagePath = 'packages/settings';
    const packageName = 'settings';
    const logger = new VoidLogger();
    let project: string;
    let originalDirectory: string;

    beforeEach(() => {
        originalDirectory = process.cwd();
        project = fs.mkdtempSync(path.join(os.tmpdir(), 'sfp-alias-merge-'));
        process.chdir(project);
        fs.writeFileSync('.forceignore', '');
        jest.spyOn(SFPLogger, 'log').mockImplementation(() => undefined);
    });

    afterEach(() => {
        process.chdir(originalDirectory);
        fs.removeSync(project);
        jest.restoreAllMocks();
    });

    function writeProject(aliasfy: boolean | { mergeMode: boolean }, type = 'source') {
        fs.writeJsonSync('sfdx-project.json', {
            packageDirectories: [{ path: packagePath, package: packageName, versionNumber: '1.0.0.3', aliasfy, type }],
            sourceApiVersion: '63.0',
        });
    }

    function addPermission(folder: string, name: string, label: string) {
        fs.outputFileSync(
            path.join(packagePath, folder, 'main', 'default', 'customPermissions', `${name}.customPermission-meta.xml`),
            `<CustomPermission xmlns="http://soap.sforce.com/2006/04/metadata"><label>${label}</label></CustomPermission>`
        );
    }

    function permission(source: string, alias: string, name: string) {
        return path.join(source, packagePath, alias, 'main', 'default', 'customPermissions', `${name}.customPermission-meta.xml`);
    }

    function addApexClass(folder: string, name: string, source: string) {
        const file = path.join(packagePath, folder, 'main', 'default', 'classes', `${name}.cls`);
        fs.outputFileSync(file, source);
        fs.writeFileSync(
            `${file}-meta.xml`,
            '<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>63.0</apiVersion><status>Active</status></ApexClass>'
        );
    }

    function addApexTest(folder: string, name: string) {
        addApexClass(folder, name, `@IsTest private class ${name} { @IsTest static void example() {} }`);
    }

    function addTrigger(folder: string, name: string) {
        const file = path.join(packagePath, folder, 'main', 'default', 'triggers', `${name}.trigger`);
        fs.outputFileSync(file, `trigger ${name} on Account (before insert) {}`);
        fs.writeFileSync(
            `${file}-meta.xml`,
            '<ApexTrigger xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>63.0</apiVersion><status>Active</status></ApexTrigger>'
        );
    }

    function addPicklist(folder: string) {
        fs.outputFileSync(
            path.join(packagePath, folder, 'main', 'default', 'objects', 'Account', 'fields', 'Status__c.field-meta.xml'),
            '<CustomField xmlns="http://soap.sforce.com/2006/04/metadata"><fullName>Status__c</fullName><label>Status</label><type>Picklist</type></CustomField>'
        );
    }

    function targetOrg(alias: string) {
        return { getAlias: async () => alias, getUsername: () => 'user@example.com', getConnection: () => undefined } as SFPOrg;
    }

    function installationOptions() {
        const options = new SfpPackageInstallationOptions();
        options.deploymentType = DeploymentType.MDAPI_DEPLOY;
        options.isInstallingForValidation = false;
        options.disableArtifactCommit = true;
        return options;
    }

    function installer(sfpPackage: SfpPackage, alias: string) {
        return new TestInstaller(sfpPackage, targetOrg(alias), installationOptions(), logger);
    }

    function mockSourceDeployment() {
        jest.spyOn(PermissionSetGroupUpdateAwaiter.prototype, 'waitTillAllPermissionSetGroupIsUpdated')
            .mockResolvedValue(undefined);
        jest.spyOn(OrgDetailsFetcher.prototype, 'getOrgDetails').mockResolvedValue({ isSandbox: true } as OrgDetails);
        return jest.spyOn(DeploySourceToOrgImpl.prototype, 'exec')
            .mockResolvedValue({ result: true, deploy_id: 'mock-deployment', message: '' });
    }

    it('validates, builds, and reads a merged artifact with alias overrides and a default fallback', async () => {
        writeProject({ mergeMode: true });
        new ProjectValidation().validateSFDXProjectJSON();
        expect(SFPLogger.log).not.toHaveBeenCalled();

        addPermission('default', 'Shared', 'Shared label');
        addPermission('default', 'Overridden', 'Default label');
        addPermission('uat', 'Overridden', 'UAT label');
        addPermission('prod', 'ProdOnly', 'Production label');
        addApexTest('default', 'SharedTest');
        addApexTest('uat', 'UatTest');
        jest.spyOn(GeneratePackageChangelog.prototype, 'exec').mockResolvedValue({
            name: packageName, from: '', to: '', commits: [],
        });

        const built = await SfpPackageBuilder.buildPackageFromProjectDirectory(logger, project, packageName);
        await ArtifactGenerator.generateArtifact(built, project, 'artifacts');
        const [artifact] = ArtifactFetcher.fetchArtifacts('artifacts');
        const read = await SfpPackageBuilder.buildPackageFromArtifact(artifact, logger);

        for (const alias of ['uat', 'prod']) {
            expect(fs.readFileSync(permission(read.sourceDir, alias, 'Shared'), 'utf8')).toContain('Shared label');
        }
        expect(fs.readFileSync(permission(read.sourceDir, 'uat', 'Overridden'), 'utf8')).toContain('UAT label');
        expect(fs.readFileSync(permission(read.sourceDir, 'prod', 'Overridden'), 'utf8')).toContain('Default label');
        expect(fs.existsSync(permission(read.sourceDir, 'uat', 'ProdOnly'))).toBe(false);
        expect(fs.existsSync(permission(project, 'uat', 'Shared'))).toBe(false);

        const orgDetails = jest.spyOn(OrgDetailsFetcher.prototype, 'getOrgDetails');
        expect(await installer(read, 'uat').selectPackageDirectory(read)).toBe(path.join(packagePath, 'uat'));
        expect(await installer(read, 'other').selectPackageDirectory(read)).toBe(path.join(packagePath, 'default'));
        expect(orgDetails).not.toHaveBeenCalled();

        orgDetails.mockResolvedValue({ isSandbox: false } as OrgDetails);
        expect(await installer(read, 'prod').selectDeploymentTests(read)).toBe('SharedTest');
        expect((await installer(read, 'uat').selectDeploymentTests(read)).split(',').sort())
            .toEqual(['SharedTest', 'UatTest']);
    });

    it('builds, deploys and checks the same main/<alias> contents from a packaged artifact', async () => {
        writeProject({ mergeMode: true });
        const putClass = (alias: string, name: string, body = '') => {
            const file = path.join(packagePath, 'main', alias, 'classes', name + '.cls');
            fs.outputFileSync(file, `public class ${name} { ${body} }`);
            fs.writeFileSync(file + '-meta.xml',
                '<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>63.0</apiVersion><status>Active</status></ApexClass>');
        };
        putClass('default', 'Shared');
        putClass('default', 'Settings', 'String shared;');
        putClass('efh-prod', 'Settings', 'String overrideValue;');
        putClass('other', 'OtherOnly');
        jest.spyOn(GeneratePackageChangelog.prototype, 'exec').mockResolvedValue({
            name: packageName, from: '', to: '', commits: [],
        });

        const built = await SfpPackageBuilder.buildPackageFromProjectDirectory(logger, project, packageName);
        await ArtifactGenerator.generateArtifact(built, project, 'artifacts');
        const [artifact] = ArtifactFetcher.fetchArtifacts('artifacts');
        const read = await SfpPackageBuilder.buildPackageFromArtifact(artifact, logger);
        const main = path.join(packagePath, 'main');
        const efh = path.join(main, 'efh-prod');
        expect(fs.existsSync(path.join(efh, 'classes/Shared.cls'))).toBe(false);
        expect(fs.readFileSync(path.join(read.sourceDir, efh, 'classes/Settings.cls'), 'utf8')).toContain('overrideValue');
        expect(fs.readFileSync(path.join(read.sourceDir, main, 'other/classes/Settings.cls'), 'utf8')).toContain('String shared');
        expect(await installer(read, 'efh-prod').selectPackageDirectory(read)).toBe(efh);
        expect(await installer(read, 'unknown').selectPackageDirectory(read)).toBe(path.join(main, 'default'));

        const deploy = mockSourceDeployment();
        const installation = await SfpPackageInstaller.installPackage(logger, read, targetOrg('efh-prod'), installationOptions());
        expect(installation.result).toBe(PackageInstallationStatus.Succeeded);
        const deployed = deploy.mock.contexts[0]['componentSet'].getSourceComponents().toArray()
            .map(component => component.fullName).sort();
        expect(deployed).toEqual(['Settings', 'Shared']);

        const org = targetOrg('efh-prod');
        jest.spyOn(org, 'getConnection').mockReturnValue({
            query: async () => ({ done: true, records: [{ Name: packageName, Version__c: read.versionNumber }] }),
        } as any);
        const baseline = await installedBaseline(org, {
            alias: 'efh-prod', artifactDir: 'artifacts', types: ['ApexClass'],
        }, project);
        expect(baseline.packages[0].folder).toBe(path.join('main', 'efh-prod'));
        expect([...baseline.expected.values()].map(item => item.fullName).sort()).toEqual(deployed);
    });

    it('keeps main/ separate from directories at the package root', async () => {
        writeProject({ mergeMode: true });
        addPermission('default', 'Outside', 'Outside main');
        addPermission('uat', 'OutsideUat', 'Outside main');
        addPermission('main/default', 'Shared', 'Shared');
        addPermission('main/uat', 'UatOnly', 'UAT');

        const built = await SfpPackageBuilder.buildPackageFromProjectDirectory(logger, project, packageName);
        built.sourceDir = built.workingDirectory;
        expect(await installer(built, 'uat').selectPackageDirectory(built)).toBe(path.join(packagePath, 'main/uat'));
        expect(await installer(built, 'other').selectPackageDirectory(built)).toBe(path.join(packagePath, 'main/default'));
        expect(fs.existsSync(permission(built.sourceDir, 'main/uat', 'Shared'))).toBe(true);
        expect(fs.existsSync(permission(built.sourceDir, 'main/uat', 'Outside'))).toBe(false);
        expect(fs.existsSync(permission(built.sourceDir, 'uat', 'Shared'))).toBe(false);
    });

    it('passes the installed alias Apex tests and coverage targets to validation', async () => {
        writeProject({ mergeMode: true });
        addApexTest('default', 'SharedTest');
        addApexTest('uat', 'UatTest');
        addApexTest('prod', 'ProdTest');
        addApexClass('prod', 'ProdClass', 'public class ProdClass {}');
        addApexClass('uat', 'UatClass', 'public class UatClass {}');
        addTrigger('prod', 'ProdTrigger');
        addTrigger('uat', 'UatTrigger');
        const built = await SfpPackageBuilder.buildPackageFromProjectDirectory(logger, project, packageName);
        built.sourceDir = built.workingDirectory;

        const deploySource = mockSourceDeployment();
        const options = installationOptions();
        options.isInstallingForValidation = true;
        const installation = await SfpPackageInstaller.installPackage(logger, built, targetOrg('prod'), options);
        expect(installation.result).toBe(PackageInstallationStatus.Succeeded);
        expect(deploySource).toHaveBeenCalledTimes(1);

        fs.writeFileSync(path.join(built.sourceDir, '.forceignore'), '**/ProdTest.cls*\n**/SharedTest.cls*\n');
        const installationWithoutTests = await SfpPackageInstaller.installPackage(logger, built, targetOrg('prod'), options);
        expect(installationWithoutTests).toMatchObject({
            result: PackageInstallationStatus.Succeeded, deploymentApex: { isApexFound: true, apexTestClassses: [] },
        });

        const runTests = jest.spyOn(TriggerApexTests.prototype, 'exec')
            .mockResolvedValue({ id: 'mock-validation', result: true, message: '' });
        for (const validationMode of [ValidationMode.FAST_FEEDBACK, ValidationMode.THOROUGH]) {
            const validate = new ValidateImpl({
                validateAgainst: ValidateAgainst.PROVIDED_ORG, validationMode,
                coverageThreshold: 75, logsGroupSymbol: [], disableArtifactCommit: true,
            });
            await expect(validate.postDeployPackage(built, installation, 'user@example.com'))
                .resolves.toMatchObject({ isToFailDeployment: false });
            await expect(validate.postDeployPackage(built, installationWithoutTests, 'user@example.com'))
                .resolves.toMatchObject({ isToFailDeployment: false });
        }

        expect(runTests).toHaveBeenCalledTimes(2);
        const [fastFeedback, thorough] = runTests.mock.contexts.map((run) => run['testOptions'] as RunSpecifiedTestsOption);
        expect(fastFeedback.specifiedTests.split(',').sort()).toEqual(['ProdTest', 'SharedTest']);
        expect(thorough.specifiedTests.split(',').sort()).toEqual(['ProdTest', 'SharedTest']);
        expect((thorough as RunAllTestsInPackageOptions).sfppackage).toMatchObject({
            apexClassWithOutTestClasses: ['ProdClass'], triggers: ['ProdTrigger'],
        });
        expect(built.apexTestClassses).toContain('UatTest');
        expect(built.apexClassWithOutTestClasses).toContain('UatClass');
    });

    it('uses the prepare ignore rules before analyzers and deployment select components', async () => {
        writeProject({ mergeMode: true });
        addApexTest('default', 'SharedTest');
        addApexTest('default', 'IgnoredTest');
        addPicklist('default');
        const built = await SfpPackageBuilder.buildPackageFromProjectDirectory(logger, project, packageName);
        built.sourceDir = built.workingDirectory;
        fs.writeFileSync(path.join(built.sourceDir, '.forceignore'), '**/classes/**\n**/fields/**\n');
        fs.outputFileSync(path.join(built.sourceDir, 'forceignores', '.prepareignore'), '**/IgnoredTest.cls*\n');
        const analyze = jest.spyOn(PicklistAnalyzer.prototype, 'analyze');
        const deploySource = mockSourceDeployment();

        const installation = await SfpPackageInstaller.installPackage(
            logger, built, targetOrg('scratch'), installationOptions(), { currentStage: Stage.PREPARE }
        );
        expect(installation).toMatchObject({
            result: PackageInstallationStatus.Succeeded, deploymentApex: { apexTestClassses: ['SharedTest'] },
        });
        const analyzed = await analyze.mock.results[0].value;
        expect(analyzed.isPickListsFound).toBe(true);
        const deployedNames = deploySource.mock.contexts[0]['componentSet'].getSourceComponents().toArray()
            .map((component) => component.fullName);
        expect(deployedNames).toEqual(expect.arrayContaining(['SharedTest', 'Account.Status__c']));
        expect(deployedNames).not.toContain('IgnoredTest');
    });

    it('isolates tracking results and reads YAML from the selected merged alias', async () => {
        writeProject({ mergeMode: true });
        addPermission('default', 'Shared', 'Shared label');
        const history = 'postDeploy/history-tracking.yml';
        const feed = 'postDeploy/feed-tracking.yml';
        fs.outputFileSync(path.join(packagePath, history), 'Account: [RootHistory__c]');
        fs.outputFileSync(path.join(packagePath, feed), 'Account: [RootFeed__c]');
        fs.outputFileSync(path.join(packagePath, 'default', history), 'Account: [SharedHistory__c]');
        fs.outputFileSync(path.join(packagePath, 'uat', history), 'Account: [UatHistory__c]');
        fs.outputFileSync(path.join(packagePath, 'uat', feed), 'Account: [UatFeed__c]');
        fs.outputFileSync(path.join(packagePath, 'empty', history), '');
        fs.outputFileSync(path.join(packagePath, 'invalid', history), '[');
        fs.outputFileSync(path.join(packagePath, 'invalid', feed), '[');
        fs.ensureDirSync(path.join(packagePath, 'prod'));
        addPicklist('uat');

        const built = await SfpPackageBuilder.buildPackageFromProjectDirectory(logger, project, packageName);
        built.sourceDir = built.workingDirectory;
        const packageTracking = {
            isPickListsFound: true,
            isFHTFieldFound: true,
            fhtFields: { Account: ['RootHistory__c'] },
            isFTFieldFound: true,
            ftFields: { Account: ['RootFeed__c'] },
        };
        expect(built).toMatchObject(packageTracking);

        expect(await installer(built, 'uat').analyzeSelectedAlias(built)).toMatchObject({
            isPickListsFound: true,
            isFHTFieldFound: true,
            fhtFields: { Account: ['UatHistory__c'] },
            isFTFieldFound: true,
            ftFields: { Account: ['UatFeed__c'] },
        });
        expect(await installer(built, 'prod').analyzeSelectedAlias(built)).toMatchObject({
            isPickListsFound: false,
            isFHTFieldFound: true,
            fhtFields: { Account: ['SharedHistory__c'] },
            isFTFieldFound: false,
            ftFields: {},
        });
        for (const alias of ['empty', 'invalid']) {
            const analyzed = await installer(built, alias).analyzeSelectedAlias(built);
            expect(analyzed['isFHTFieldFound']).toBe(false);
            expect(analyzed['fhtFields']).toEqual({});
            expect(analyzed['isFTFieldFound']).toBe(false);
            expect(analyzed['ftFields']).toEqual({});
        }
        for (const configFile of [history, feed]) {
            expect(SFPLogger.log).toHaveBeenCalledWith(
                expect.stringContaining(path.join(built.sourceDir, packagePath, 'invalid', configFile)),
                LoggerLevel.WARN, logger
            );
        }
        expect(built).toMatchObject(packageTracking);
    });

    it.each(['', 'main'])('keeps classic aliases separate and limits fallback to sandboxes (root: "%s")', async root => {
        writeProject(true);
        const shared = path.join(root, 'default');
        const uat = path.join(root, 'uat');
        addPermission(shared, 'Shared', 'Shared label');
        addPermission(uat, 'UatOnly', 'UAT label');

        const built = await SfpPackageBuilder.buildPackageFromProjectDirectory(logger, project, packageName);
        built.sourceDir = built.workingDirectory;
        expect(fs.existsSync(permission(built.sourceDir, uat, 'Shared'))).toBe(false);
        expect(await installer(built, 'uat').selectPackageDirectory(built)).toBe(path.join(packagePath, uat));

        const orgDetails = jest.spyOn(OrgDetailsFetcher.prototype, 'getOrgDetails');
        orgDetails.mockResolvedValueOnce({ isSandbox: true } as OrgDetails);
        orgDetails.mockResolvedValueOnce({ isSandbox: false } as OrgDetails);
        expect(await installer(built, 'other').selectPackageDirectory(built)).toBe(path.join(packagePath, shared));
        await expect(installer(built, 'other').selectPackageDirectory(built)).rejects.toThrow('does not have an alias');
    });

    it('overrides one LWC bundle file and inherits its other files', async () => {
        writeProject({ mergeMode: true });
        const bundle = 'main/default/lwc/customerWidget';
        const html = '<template>Shared</template>';
        const metadata = '<LightningComponentBundle xmlns="http://soap.sforce.com/2006/04/metadata">' +
            '<apiVersion>63.0</apiVersion><isExposed>false</isExposed></LightningComponentBundle>';
        const defaultJavaScript = "import { LightningElement } from 'lwc'; export default class CustomerWidget extends LightningElement {}";
        const prodJavaScript = defaultJavaScript.replace('{}', '{ title = "Production"; }');

        fs.outputFileSync(path.join(packagePath, 'default', bundle, 'customerWidget.js'), defaultJavaScript);
        fs.outputFileSync(path.join(packagePath, 'default', bundle, 'customerWidget.html'), html);
        fs.outputFileSync(path.join(packagePath, 'default', bundle, 'customerWidget.js-meta.xml'), metadata);
        fs.outputFileSync(path.join(packagePath, 'prod', bundle, 'customerWidget.js'), prodJavaScript);

        const built = await SfpPackageBuilder.buildPackageFromProjectDirectory(logger, project, packageName);
        const prodBundle = path.join(built.workingDirectory, packagePath, 'prod', bundle);
        expect(fs.readFileSync(path.join(prodBundle, 'customerWidget.js'), 'utf8')).toBe(prodJavaScript);
        expect(fs.readFileSync(path.join(prodBundle, 'customerWidget.html'), 'utf8')).toBe(html);
        expect(fs.readFileSync(path.join(prodBundle, 'customerWidget.js-meta.xml'), 'utf8')).toBe(metadata);
    });

    it.each(['', 'main'])('accepts an alias without a default and skips it during prepare (root: "%s")', async root => {
        writeProject({ mergeMode: true });
        addPermission(path.join(root, 'uat'), 'UatOnly', 'UAT label');

        const built = await SfpPackageBuilder.buildPackageFromProjectDirectory(logger, project, packageName);
        built.sourceDir = built.workingDirectory;
        expect(await installer(built, 'uat').selectPackageDirectory(built)).toBe(path.join(packagePath, root, 'uat'));
        await expect(installer(built, 'other').selectPackageDirectory(built)).rejects.toThrow('does not have an alias');

        const props = {
            targetUsername: 'user@example.com',
            artifactDir: 'artifacts',
            deploymentMode: DeploymentMode.NORMAL,
            isTestsToBeTriggered: false,
            skipIfPackageInstalled: false,
            waitTime: 60,
            logger,
        };
        const artifacts = { [packageName]: { sfpPackage: built, sourceDirectory: built.sourceDir } };
        const deployer = new DeployImpl({ ...props, currentStage: Stage.DEPLOY });
        expect(deployer['getPackagesToDeploy'](built.projectConfig, artifacts)).toEqual([built]);
        const preparer = new DeployImpl({ ...props, currentStage: Stage.PREPARE });
        expect(preparer['getPackagesToDeploy'](built.projectConfig, artifacts)).toEqual([]);
    });

    it('rejects merge mode for data packages', async () => {
        writeProject({ mergeMode: true }, 'data');
        await expect(SfpPackageBuilder.buildPackageFromProjectDirectory(logger, project, packageName))
            .rejects.toThrow('only supported for source packages');
    });

    it.each(['', 'main'])('selects only packages with a shared default for prepare (root: "%s")', async root => {
        const projectConfig = {
            packageDirectories: [
                {
                    path: 'merged', package: 'merged', versionNumber: '1.0.0.0', aliasfy: { mergeMode: true },
                    buildCollection: ['alias-only'],
                },
                { path: 'alias-only', package: 'alias-only', versionNumber: '1.0.0.0', aliasfy: { mergeMode: true } },
                { path: 'standard', package: 'standard', versionNumber: '1.0.0.0', aliasfy: true },
            ],
        };
        fs.writeJsonSync('sfdx-project.json', projectConfig);
        fs.ensureDirSync(path.join('merged', root, 'default'));
        fs.ensureDirSync(path.join('alias-only', root, 'uat/main/default'));
        jest.spyOn(PackageDiffImpl.prototype, 'exec').mockResolvedValue({ isToBeBuilt: true, reason: 'changed' });

        const builder = new BuildImpl({
            currentStage: Stage.PREPARE,
            executorcount: 1,
            waitTime: 60,
            isQuickBuild: false,
            isDiffCheckEnabled: false,
            buildNumber: 1,
            isBuildAllAsSourcePackages: false,
        });
        builder['projectConfig'] = projectConfig;
        const resolver = new ImpactedPackagesResolver({ currentStage: Stage.PREPARE, projectDirectory: project }, logger);
        expect(builder['getPackagesToBeBuilt'](project)).toEqual(['merged']);
        expect(resolver['getPackagesToBeBuilt'](project)).toEqual(['merged']);
        expect([...(await builder['filterPackagesToBeBuiltByChanged'](project, ['merged'], undefined)).keys()])
            .toEqual(['merged']);
        expect([...(await resolver.getImpactedPackages()).keys()]).toEqual(['merged']);
    });

    it.each([undefined, {}])('skips artifact installation for an alias-only prepare project (fetch config %j)', async (fetchArtifacts) => {
        writeProject({ mergeMode: true });
        fs.ensureDirSync(path.join(packagePath, 'uat'));
        const prepare = new PrepareImpl(undefined, { fetchArtifacts } as PoolConfig, LoggerLevel.INFO);

        await expect(prepare['getPackageArtifacts']()).resolves.toBe(false);
    });

    it('resolves external dependencies required by prepare packages and their dependencies', async () => {
        const projectConfig = {
            packageDirectories: [
                {
                    path: 'merged', package: 'merged', versionNumber: '1.0.0.0', aliasfy: { mergeMode: true },
                    dependencies: [{ package: 'shared' }, { package: 'indirect', versionNumber: '1.0.0.LATEST' }],
                },
                {
                    path: 'alias-only', package: 'alias-only', versionNumber: '1.0.0.0', aliasfy: { mergeMode: true },
                    dependencies: [{ package: 'missing' }, { package: 'shared' }],
                },
                {
                    path: 'indirect', package: 'indirect', versionNumber: '1.0.0.0', aliasfy: { mergeMode: true },
                    dependencies: [{ package: 'transitive' }],
                },
            ],
            packageAliases: {
                shared: '04t000000000001AAA', indirect: '0Ho000000000001AAA', transitive: '04t000000000002AAA',
            },
        };
        fs.ensureDirSync('merged/default');
        fs.ensureDirSync('alias-only/uat');
        fs.ensureDirSync('indirect/uat');
        fs.writeJsonSync('sfdx-project.json', projectConfig);
        const prepare = new PrepareImpl(targetOrg('devhub'), {} as PoolConfig, LoggerLevel.INFO);
        const poolDependencies = await prepare['resolvePoolDependencies'](projectConfig);
        expect(poolDependencies.map((dependency) => dependency.name)).toEqual(['shared', 'transitive']);

        const builder = new BuildImpl({
            currentStage: Stage.PREPARE, projectDirectory: project, executorcount: 1, waitTime: 60,
            isQuickBuild: true, isDiffCheckEnabled: false, buildNumber: 1, isBuildAllAsSourcePackages: false,
        });
        const buildConfig = await builder['resolvePackageDependencies'](projectConfig);
        expect(buildConfig.packageDirectories.map((pkg) => pkg.package)).toEqual(['indirect', 'merged']);
        expect(buildConfig.packageDirectories[1].dependencies).toContainEqual({ package: 'transitive' });

        jest.spyOn(SFPOrg, 'create').mockResolvedValue(targetOrg('scratch'));
        const install = jest.spyOn(InstallUnlockedPackageCollection.prototype, 'install').mockResolvedValue(undefined);
        const job = new PrepareOrgJob({ releaseConfigFile: 'release.yml' } as PoolConfig, []);
        const selectedPackage = Object.assign(new SfpPackage(), { package_name: 'merged' });
        await job.preDeployPackage(selectedPackage, 'scratch', [], 'devhub', logger);
        expect(install.mock.calls[0][0].map((dependency) => dependency.name)).toEqual(['shared', 'transitive']);
    });
});

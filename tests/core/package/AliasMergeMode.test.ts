import * as fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import SFPLogger, { VoidLogger } from '@flxbl-io/sfp-logger';
import ArtifactFetcher from '../../../src/core/artifacts/ArtifactFetcher';
import ArtifactGenerator from '../../../src/core/artifacts/generators/ArtifactGenerator';
import GeneratePackageChangelog from '../../../src/core/changelog/GeneratePackageChangelog';
import { DeploymentType } from '../../../src/core/deployers/DeploymentExecutor';
import OrgDetailsFetcher, { OrgDetails } from '../../../src/core/org/OrgDetailsFetcher';
import SFPOrg from '../../../src/core/org/SFPOrg';
import SfpPackage from '../../../src/core/package/SfpPackage';
import SfpPackageBuilder from '../../../src/core/package/SfpPackageBuilder';
import { SfpPackageInstallationOptions } from '../../../src/core/package/packageInstallers/InstallPackage';
import InstallSourcePackageImpl from '../../../src/core/package/packageInstallers/InstallSourcePackageImpl';
import ProjectConfig from '../../../src/core/project/ProjectConfig';
import ImpactedPackagesResolver from '../../../src/impl/impact/ImpactedPackagesResolver';
import BuildImpl from '../../../src/impl/parallelBuilder/BuildImpl';
import { Stage } from '../../../src/impl/Stage';
import ProjectValidation from '../../../src/ProjectValidation';

class TestInstaller extends InstallSourcePackageImpl {
    async selectPackageDirectory(sfpPackage: SfpPackage): Promise<string> {
        this.packageDescriptor = ProjectConfig.getSFDXPackageDescriptor(sfpPackage.sourceDir, sfpPackage.packageName);
        await this.setPackageDirectoryForPackage();
        return this.packageDirectory;
    }

    async selectDeploymentTests(sfpPackage: SfpPackage): Promise<string> {
        await this.selectPackageDirectory(sfpPackage);
        const options = await this.generateDeploymentOptions('60', true, false, 'user@example.com', '63.0');
        return options.specifiedTests;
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

    function addApexTest(folder: string, name: string) {
        const file = path.join(packagePath, folder, 'main', 'default', 'classes', `${name}.cls`);
        fs.outputFileSync(file, `@IsTest private class ${name} { @IsTest static void example() {} }`);
        fs.writeFileSync(
            `${file}-meta.xml`,
            '<ApexClass xmlns="http://soap.sforce.com/2006/04/metadata"><apiVersion>63.0</apiVersion><status>Active</status></ApexClass>'
        );
    }

    function installer(sfpPackage: SfpPackage, alias: string) {
        const org = { getAlias: async () => alias, getUsername: () => 'user@example.com' } as SFPOrg;
        const options = new SfpPackageInstallationOptions();
        options.deploymentType = DeploymentType.MDAPI_DEPLOY;
        options.isInstallingForValidation = false;
        return new TestInstaller(sfpPackage, org, options, logger);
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

    it('preserves ordinary aliasfy without merging and limits its fallback to sandboxes', async () => {
        writeProject(true);
        addPermission('default', 'Shared', 'Shared label');
        addPermission('uat', 'UatOnly', 'UAT label');

        const built = await SfpPackageBuilder.buildPackageFromProjectDirectory(logger, project, packageName);
        built.sourceDir = built.workingDirectory;
        expect(fs.existsSync(permission(built.sourceDir, 'uat', 'Shared'))).toBe(false);

        const orgDetails = jest.spyOn(OrgDetailsFetcher.prototype, 'getOrgDetails');
        orgDetails.mockResolvedValueOnce({ isSandbox: true } as OrgDetails);
        orgDetails.mockResolvedValueOnce({ isSandbox: false } as OrgDetails);
        expect(await installer(built, 'other').selectPackageDirectory(built)).toBe(path.join(packagePath, 'default'));
        await expect(installer(built, 'other').selectPackageDirectory(built)).rejects.toThrow('does not have an alias');
    });

    it('accepts a matching alias without a default and rejects a missing alias and default', async () => {
        writeProject({ mergeMode: true });
        addPermission('uat', 'UatOnly', 'UAT label');

        const built = await SfpPackageBuilder.buildPackageFromProjectDirectory(logger, project, packageName);
        built.sourceDir = built.workingDirectory;
        expect(await installer(built, 'uat').selectPackageDirectory(built)).toBe(path.join(packagePath, 'uat'));
        await expect(installer(built, 'other').selectPackageDirectory(built)).rejects.toThrow('does not have an alias');
    });

    it('rejects merge mode for data packages', async () => {
        writeProject({ mergeMode: true }, 'data');
        await expect(SfpPackageBuilder.buildPackageFromProjectDirectory(logger, project, packageName))
            .rejects.toThrow('only supported for source packages');
    });

    it('includes merge-mode source packages when prepare selects packages to build', () => {
        fs.writeJsonSync('sfdx-project.json', {
            packageDirectories: [
                { path: 'merged', package: 'merged', versionNumber: '1.0.0.0', aliasfy: { mergeMode: true } },
                { path: 'standard', package: 'standard', versionNumber: '1.0.0.0', aliasfy: true },
            ],
        });

        const builder = new BuildImpl({
            currentStage: Stage.PREPARE,
            executorcount: 1,
            waitTime: 60,
            isQuickBuild: false,
            isDiffCheckEnabled: false,
            buildNumber: 1,
            isBuildAllAsSourcePackages: false,
        });
        const resolver = new ImpactedPackagesResolver({ currentStage: Stage.PREPARE }, logger);
        expect(builder['getPackagesToBeBuilt'](project)).toEqual(['merged']);
        expect(resolver['getPackagesToBeBuilt'](project)).toEqual(['merged']);
    });
});

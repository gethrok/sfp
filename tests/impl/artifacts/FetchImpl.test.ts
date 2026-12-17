import { ConsoleLogger } from '@flxbl-io/sfp-logger';
import AdmZip from 'adm-zip';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { createSync } from 'tar';
import Fetch from '../../../src/commands/artifacts/fetch';
import Patch from '../../../src/commands/repo/patch';
import Git from '../../../src/core/git/Git';
import GitTags from '../../../src/core/git/GitTags';
import SFPOrg from '../../../src/core/org/SFPOrg';
import FetchArtifactSelector from '../../../src/impl/artifacts/FetchArtifactSelector';
import FetchImpl from '../../../src/impl/artifacts/FetchImpl';
import ReleaseDefinition from '../../../src/impl/release/ReleaseDefinition';
import ReleaseDefinitionLoader from '../../../src/impl/release/ReleaseDefinitionLoader';
import ReleaseImpl, { ReleaseProps } from '../../../src/impl/release/ReleaseImpl';

describe('artifact download and release checks', () => {
    const originalDirectory = process.cwd();
    const originalExitCode = process.exitCode;
    const logger = new ConsoleLogger();
    const definition: ReleaseDefinition = {
        release: 'example',
        skipIfAlreadyInstalled: false,
        skipArtifactUpdate: false,
        artifacts: { core: '1.0.0-1', billing: '1.0.0.1' },
    };
    const download = jest.fn<void, [string, string, string, boolean]>();
    let directory: string;

    function writeZip(name: string, dir: string, version: string) {
        const folder = name + '_sfpowerscripts_artifact';
        const metadata = { package_name: name, package_version_number: version, package_type: 'source',
            repository_url: 'https://example.invalid/team/project.git', creation_details: { timestamp: 1 } };
        const project = { packageDirectories: Object.keys(definition.artifacts).map(pkg => ({
            package: pkg, path: pkg, versionNumber: '1.0.0.0',
        })) };
        const archive = new AdmZip();
        const files = {
            'artifact_metadata.json': metadata, 'changelog.json': {},
            'source/sfdx-project.json': project, 'source/manifests/sfdx-project.json.ori': project,
        };
        for (const [file, contents] of Object.entries(files)) {
            archive.addFile(folder + '/' + file, Buffer.from(JSON.stringify(contents)));
        }
        archive.writeZip(path.join(dir, folder + '_' + version + '.zip'));
    }

    beforeEach(() => {
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sfp-fetch-'));
        process.chdir(directory);
        process.exitCode = 0;
        jest.spyOn(Git, 'initiateRepo').mockResolvedValue({} as Git);
        download.mockReset().mockImplementation(writeZip);
        jest.spyOn(FetchArtifactSelector.prototype, 'getArtifactFetcher').mockReturnValue({ fetchArtifact: download });
    });

    afterEach(() => {
        jest.restoreAllMocks();
        process.exitCode = originalExitCode;
        process.chdir(originalDirectory);
        fs.removeSync(directory);
    });

    function runRelease() {
        return new ReleaseImpl({ releaseDefinitions: [definition], targetOrg: 'test' } as ReleaseProps, logger).exec();
    }

    async function runFetch() {
        jest.spyOn(ReleaseDefinitionLoader, 'loadReleaseDefinition').mockResolvedValue(definition);
        const command: Fetch = Object.assign(Object.create(Fetch.prototype), {
            flags: { artifactdir: 'artifacts', releasedefinition: 'example.yml' },
        });
        await command.execute();
    }

    it.each(['partial', 'all', 'empty output', 'wrong version'])('stops before org access on %s failure', async mode => {
        const createOrg = jest.spyOn(SFPOrg, 'create').mockRejectedValue(new Error('unexpected org access'));
        download.mockImplementation((name, dir, version) => {
            if (mode === 'all') throw new Error('registry unavailable');
            if (name === 'core') return writeZip(name, dir, version);
            if (mode === 'partial') throw new Error('download failed');
            if (mode === 'wrong version') writeZip(name, dir, '1.0.0.2');
        });
        await expect(runRelease()).rejects.toThrow('billing@1.0.0.1');
        expect(createOrg).not.toHaveBeenCalled();
    });

    it('allows a complete release to proceed to the dependency installation step', async () => {
        const createOrg = jest.spyOn(SFPOrg, 'create').mockRejectedValue(new Error('stop at org boundary'));
        await expect(runRelease()).rejects.toThrow('Failed to install package dependencies');
        expect(createOrg).toHaveBeenCalledTimes(1);
    });

    it('signals a partial failure to CI and prints the missing artifact', async () => {
        download.mockImplementationOnce(writeZip).mockImplementationOnce(() => { throw new Error('missing'); });
        const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        await runFetch();
        expect(process.exitCode).toBe(1);
        expect(log).toHaveBeenCalledWith(expect.stringContaining('billing@1.0.0.1'));
    });

    it('leaves the exit code successful when all downloads match', async () => {
        await runFetch();
        expect(process.exitCode).toBe(0);
    });

    it('stops repo patch before overwriting modules with a partial release', async () => {
        jest.spyOn(ReleaseDefinitionLoader, 'loadReleaseDefinition').mockResolvedValue(definition);
        const git = { createBranch: jest.fn(), deleteTempoRepoIfAny: jest.fn(), getRepositoryPath: jest.fn() };
        jest.spyOn(Git, 'initiateRepoAtTempLocation').mockResolvedValue(git as unknown as Git);
        download.mockImplementationOnce(writeZip).mockImplementationOnce(() => undefined);
        const command: Patch = Object.assign(Object.create(Patch.prototype), {
            flags: { releasedefinitions: ['example.yml'], targetbranchname: 'patch' },
        });
        await expect(command.execute()).rejects.toThrow('billing@1.0.0.1');
        expect(git.getRepositoryPath).not.toHaveBeenCalled();
        expect(git.deleteTempoRepoIfAny).toHaveBeenCalledTimes(1);
    });

    it('checks npm tarball metadata against the resolved tag and accepts Salesforce build numbers', async () => {
        jest.spyOn(GitTags.prototype, 'getVersionFromLatestTag').mockResolvedValue('1.0.0-1');
        download.mockImplementation((name, dir) => {
            fs.outputJsonSync('package/artifact_metadata.json', { package_name: name, package_version_number: '1.0.0.1' });
            createSync({ gzip: true, file: path.join(dir, 'scope-core_sfpowerscripts_artifact-1.0.0-1.tgz') }, ['package']);
        });
        const fetcher = new FetchImpl('artifacts', undefined, 'scope', undefined, logger);
        const result = await fetcher.fetchArtifacts([{ ...definition, artifacts: { core: 'LATEST_GIT_TAG' } }]);
        expect(result.failed).toEqual([]);
        expect(result.success).toHaveLength(1);
    });

    it('requires each release directory to contain its own copy of a shared artifact', async () => {
        const fetcher = new FetchImpl('artifacts', undefined, 'scope', undefined, logger);
        const result = await fetcher.fetchArtifacts([definition, { ...definition, release: 'second' }]);
        expect(result.failed).toEqual([]);
        expect(result.success).toHaveLength(4);
    });

    it('rejects the wrong package even if the script exits successfully', async () => {
        download.mockImplementationOnce((name, dir, version) => writeZip('unrelated', dir, version));
        await expect(runRelease()).rejects.toThrow('unrelated@1.0.0-1');
    });
});

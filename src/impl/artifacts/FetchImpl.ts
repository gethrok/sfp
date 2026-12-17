import * as fs from 'fs-extra';
import Git from '../../core/git/Git';
import GitTags from '../../core/git/GitTags';
import ReleaseDefinition from '../release/ReleaseDefinition';
import ArtifactFetcher from '../../core/artifacts/ArtifactFetcher';
import * as rimraf from 'rimraf';
import FetchArtifactSelector from './FetchArtifactSelector';
import _ from 'lodash';
import path from 'path';
import FileUtils from '../../core/utils/Fileutils';
import SFPLogger, { Logger, LoggerLevel } from '@flxbl-io/sfp-logger';

export default class FetchImpl {
    constructor(
        private artifactDirectory: string,
        private scriptPath: string,
        private scope: string,
        private npmrcPath: string,
        private logger:Logger
    ) {
        if (!fs.existsSync(artifactDirectory)) fs.mkdirpSync(artifactDirectory);
    }

    /** Consumers that modify an org or repository require the entire release. */
    public async fetchRequiredArtifacts(releaseDefinitions: ReleaseDefinition[]): Promise<void> {
        const { failed } = await this.fetchArtifacts(releaseDefinitions);
        if (failed.length) {
            const missing = failed.map(({ name, version }) => `${name}@${version}`).join(', ');
            throw new Error(`Failed to fetch required artifacts: ${missing}`);
        }
    }

    public async fetchArtifacts(
        releaseDefinitions: ReleaseDefinition[]
    ): Promise<{
        success: ArtifactVersion[];
        failed: ArtifactVersion[];
    }> {
        const git: Git = await Git.initiateRepo();

        const fetchedArtifacts: { success: ArtifactVersion[]; failed: ArtifactVersion[] } = {
            success: [],
            failed: [],
        };

        const destinations = new Set<string>();

        for (const releaseDefinition of releaseDefinitions) {
            let revisedArtifactDirectory = path.join(
                this.artifactDirectory,
                releaseDefinition.release.replace(/[/\\?%*:|"<>]/g, '-')
            );
            if (releaseDefinition.releaseConfigName) {
                revisedArtifactDirectory = path.join(
                    this.artifactDirectory,
                    releaseDefinition.releaseConfigName.replace(/[/\\?%*:|"<>]/g, '-'),
                    releaseDefinition.release.replace(/[/\\?%*:|"<>]/g, '-')
                );
            }

            // A later definition must never erase the verified output of an earlier one.
            if (destinations.has(revisedArtifactDirectory)) {
                throw new Error(`Multiple release definitions use the same artifact directory: ${revisedArtifactDirectory}`);
            }
            destinations.add(revisedArtifactDirectory);
            rimraf.sync(revisedArtifactDirectory);
            fs.mkdirpSync(revisedArtifactDirectory);

            const downloaded = new Map<string, string>();
            for (const [name, version] of Object.entries(releaseDefinition.artifacts)) {
                try {
                    const resolvedVersion = await this.fetchAnArtifact(
                        { name, version },
                        git,
                        this.scriptPath,
                        this.scope,
                        this.npmrcPath,
                        revisedArtifactDirectory
                    );
                    downloaded.set(name, resolvedVersion);
                } catch (error) {
                    SFPLogger.log(error.message, LoggerLevel.DEBUG, this.logger);
                    fetchedArtifacts.failed.push({ name, version });
                }
            }

            // A successful download process can still leave an empty directory or the wrong archive.
            const actual = new Map<string, string>();
            for (const file of ArtifactFetcher.findArtifacts(revisedArtifactDirectory)) {
                const { name, version } = ArtifactFetcher.readIdentity(file);
                if (actual.has(name) || !Object.prototype.hasOwnProperty.call(releaseDefinition.artifacts, name)) {
                    throw new Error(`Unexpected or duplicate artifact ${name}@${version} in ${revisedArtifactDirectory}`);
                }
                actual.set(name, version);
            }
            for (const [name, expected] of downloaded) {
                const found = actual.get(name);
                const artifact = { name, version: releaseDefinition.artifacts[name] };
                // npm uses 1.2.3-4 for the Salesforce version 1.2.3.4.
                if (found && found.replace('-', '.') === expected.replace('-', '.')) {
                    fetchedArtifacts.success.push(artifact);
                } else {
                    SFPLogger.log(
                        `Expected ${name}@${expected} in ${revisedArtifactDirectory}, found ${found ?? 'no archive'}`,
                        LoggerLevel.ERROR, this.logger
                    );
                    fetchedArtifacts.failed.push(artifact);
                }
            }
        }

        return fetchedArtifacts;
    }

    public async fetchArtifactsProvidedVersion(
        artifactVersions: ArtifactVersion[]
    ): Promise<{
        success: ArtifactVersion[];
        failed: ArtifactVersion[];
    }> {
        const git: Git = await Git.initiateRepo();

        let fetchedArtifacts: { success: ArtifactVersion[]; failed: ArtifactVersion[] } = {
            success: [],
            failed: [],
        };

        let allArtifacts: ArtifactVersion[] = _.clone(artifactVersions);
        let revisedArtifactDirectory = path.join(this.artifactDirectory, FileUtils.makefolderid(8));
        rimraf.sync(revisedArtifactDirectory);
        fs.mkdirpSync(revisedArtifactDirectory);

        let i: number;

        for (const artifactVersion of artifactVersions) {
            try {
                await this.fetchAnArtifact(
                    artifactVersion,
                    git,
                    this.scriptPath,
                    this.scope,
                    this.npmrcPath,
                    revisedArtifactDirectory
                );

                fetchedArtifacts.success.push(artifactVersion);
            } catch (error) {
                SFPLogger.log(error.message,LoggerLevel.DEBUG,this.logger);
                fetchedArtifacts.failed.push(artifactVersion);
            }
        }

        return fetchedArtifacts;
    }

    private async fetchAnArtifact(
        artifact: ArtifactVersion,
        git: Git,
        scriptPath: string,
        scope: string,
        npmrcPath: string,
        revisedArtifactDirectory: string
    ) {
        let version: string;
        if (artifact.version === 'LATEST_TAG' || artifact.version === 'LATEST_GIT_TAG') {
            let latestGitTagVersion: GitTags = new GitTags(git, artifact.name);
            version = await latestGitTagVersion.getVersionFromLatestTag();
        } else version = artifact.version;

        let artifactFetcher = new FetchArtifactSelector(scriptPath, scope, npmrcPath).getArtifactFetcher();
        artifactFetcher.fetchArtifact(artifact.name, revisedArtifactDirectory, version, false);
        return version;
    }
}
export type ArtifactVersion = {
    name: string;
    version: string;
};

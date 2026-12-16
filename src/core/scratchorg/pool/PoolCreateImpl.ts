import { Org } from '@salesforce/core';
import Bottleneck from 'bottleneck';
import { PoolConfig } from './PoolConfig';
import { PoolBaseImpl } from './PoolBaseImpl';
import ScratchOrg from '../ScratchOrg';
import ScratchOrgInfoFetcher from './services/fetchers/ScratchOrgInfoFetcher';
import ScratchOrgLimitsFetcher from './services/fetchers/ScratchOrgLimitsFetcher';
import ScratchOrgInfoAssigner, { UnconfirmedAvailabilityError } from './services/updaters/ScratchOrgInfoAssigner';
import * as rimraf from 'rimraf';
import * as fs from 'fs-extra';
import PoolJobExecutor from './PoolJobExecutor';
import { PoolError, PoolErrorCodes } from './PoolError';
import SFPLogger, { COLOR_KEY_MESSAGE, LoggerLevel } from '@flxbl-io/sfp-logger';
import { Result, ok, err } from 'neverthrow';
import SFPStatsSender from '../../stats/SFPStatsSender';
import { EOL } from 'os';
import OrgDetailsFetcher from '../../org/OrgDetailsFetcher';
import ScratchOrgOperator from '../ScratchOrgOperator';
import PoolFetchImpl from './PoolFetchImpl';
import { COLOR_SUCCESS } from '@flxbl-io/sfp-logger';
import { COLOR_ERROR } from '@flxbl-io/sfp-logger';
import getFormattedTime from '../../utils/GetFormattedTime';
import path from 'path';
const retry = require('async-retry');

export default class PoolCreateImpl extends PoolBaseImpl {
    private readonly preparationLimiter: Bottleneck;
    private limits: any;
    private scratchOrgInfoFetcher: ScratchOrgInfoFetcher;
    private scratchOrgInfoAssigner: ScratchOrgInfoAssigner;
    private scratchOrgOperator: ScratchOrgOperator;
    private totalToBeAllocated: number;

    public constructor(
        hubOrg: Org,
        private pool: PoolConfig,
        private poolScriptExecutor: PoolJobExecutor,
        private logLevel: LoggerLevel
    ) {
        super(hubOrg);
        this.preparationLimiter = new Bottleneck({ maxConcurrent: pool.batchSize });
    }

    protected async onExec(): Promise<Result<PoolConfig, PoolError>> {
        await this.hubOrg.refreshAuth();

        //fetch current status limits
        this.limits = await new ScratchOrgLimitsFetcher(this.hubOrg).getScratchOrgLimits();

        //Create Service classes
        this.scratchOrgInfoFetcher = new ScratchOrgInfoFetcher(this.hubOrg);
        this.scratchOrgInfoAssigner = new ScratchOrgInfoAssigner(this.hubOrg);

        //Create Operator
        this.scratchOrgOperator = new ScratchOrgOperator(this.hubOrg);

        // Setup Logging Directory
        rimraf.sync('script_exec_outputs');
        fs.mkdirpSync('script_exec_outputs');

        //Compute allocation
        try {
            SFPLogger.log(COLOR_KEY_MESSAGE('Computing Allocation..'), LoggerLevel.INFO);
            try {
                this.totalToBeAllocated = await this.computeAllocation();
            } catch (error) {
                return err({
                    success: 0,
                    failed: 0,
                    message: `Unable to access fields on ScratchOrgInfo, Please check the profile being used`,
                    errorCode: PoolErrorCodes.PrerequisiteMissing,
                });
            }

            if (this.totalToBeAllocated === 0) {
                if (this.limits.ActiveScratchOrgs.Remaining > 0 || this.pool.snapshotPool) {
                    return err({
                        success: 0,
                        failed: 0,
                        message: `The tag provided ${this.pool.tag} is currently at the maximum capacity , No scratch orgs will be allocated`,
                        errorCode: PoolErrorCodes.Max_Capacity,
                    });
                } else {
                    return err({
                        success: 0,
                        failed: 0,
                        message: `There is no capacity to create a pool at this time, Please try again later`,
                        errorCode: PoolErrorCodes.No_Capacity,
                    });
                }
            }
            if (!this.pool.snapshotPool) {
                this.pool.scratchOrgs = await this.generateScratchOrgs(this.pool);
            } else {
                this.pool.scratchOrgs = await this.fetchScratchOrgsFromSnapshotPool(
                    this.pool,
                    this.scratchOrgInfoFetcher,
                    this.scratchOrgInfoAssigner
                );
                const completed = await Promise.all(this.pool.scratchOrgs.map((org) => this.prepareOrg(org)));
                this.pool.scratchOrgs = completed.filter((org): org is ScratchOrg => !!org);
            }
        } catch (error) {
            return err({
                success: 0,
                failed: this.pool.failedToCreate,
                message: `All requested scratch orgs failed to provision, Please check your code or config \n Failed with ${error.message}`,
                errorCode: PoolErrorCodes.UnableToProvisionAny,
            });
        }

        this.pool = await this.finalizeGeneratedScratchOrgs(
            this.pool,
            this.scratchOrgOperator,
            this.scratchOrgInfoFetcher
        );

        if (!this.pool.scratchOrgs || this.pool.scratchOrgs.length == 0) {
            return err({
                success: 0,
                failed: this.pool.failedToCreate,
                message: `All requested scratch orgs failed to provision, Please check your code or config`,
                errorCode: PoolErrorCodes.UnableToProvisionAny,
            });
        }
        return ok(this.pool);
    }

    private async computeAllocation(): Promise<number> {
        //Compute current pool requirement
        const activeCount = await this.scratchOrgInfoFetcher.getCountOfActiveScratchOrgsByTag(this.pool.tag);
        return this.allocateScratchOrgsPerTag(this.limits.ActiveScratchOrgs.Remaining, activeCount, this.pool);
    }

    private allocateScratchOrgsPerTag(
        remainingScratchOrgs: number,
        countOfActiveScratchOrgs: number,
        pool: PoolConfig
    ) {
        pool.current_allocation = countOfActiveScratchOrgs;
        pool.to_allocate = 0;
        pool.to_satisfy_max =
            pool.maxAllocation - pool.current_allocation > 0 ? pool.maxAllocation - pool.current_allocation : 0;

        if (pool.snapshotPool && pool.to_satisfy_max > 0){
            pool.to_allocate = pool.to_satisfy_max;
        } else if(pool.to_satisfy_max > 0 && pool.to_satisfy_max <= remainingScratchOrgs){
            pool.to_allocate = pool.to_satisfy_max;
        } else if (pool.to_satisfy_max > 0 && pool.to_satisfy_max > remainingScratchOrgs) {
            pool.to_allocate = remainingScratchOrgs;
        }

        SFPLogger.log(
            `${EOL}Current Allocation of ScratchOrgs in the pool ${this.pool.tag}: ` + pool.current_allocation,
            LoggerLevel.INFO
        );
        SFPLogger.log('Remaining Active scratchOrgs in the org: ' + remainingScratchOrgs, LoggerLevel.INFO);
        SFPLogger.log('ScratchOrgs to be allocated: ' + pool.to_allocate, LoggerLevel.INFO);
        return pool.to_allocate;
    }

    private async generateScratchOrgs(pool: PoolConfig): Promise<ScratchOrg[]> {
        SFPLogger.log(COLOR_KEY_MESSAGE('Generate Scratch Orgs..'), LoggerLevel.INFO);
        addDescriptionToScratchOrg(pool);

        // Independent limits let creation keep running while earlier orgs verify and deploy.
        const creation = new Bottleneck({ maxConcurrent: pool.batchSize });
        const verification = new Bottleneck({ maxConcurrent: pool.batchSize });
        const startTime = Date.now();
        const requests = Array.from({ length: pool.to_allocate }, (_, index) =>
            creation.schedule(() =>
                this.scratchOrgOperator.create(`SO${index + 1}`, pool.configFilePath, pool.expiry, pool.waitTime, pool)
            )
        );

        const jobs = requests.map(async (request) => {
            let org: ScratchOrg;
            try {
                org = await request;
            } catch (error) {
                const message = error.message?.includes('The client has timed out')
                    ? `Salesforce did not respond within ${pool.waitTime} minutes. Consider increasing waitTime.`
                    : error.message;
                SFPLogger.log(`Scratch org creation failed: ${message}`, LoggerLevel.WARN);
                return;
            }

            try {
                await verification.schedule(() => this.verifyOrg(org));
            } catch (error) {
                SFPLogger.log(`Unable to verify ${org.username}: ${error.message}`, LoggerLevel.WARN);
                return;
            }

            return this.prepareOrg(org);
        });

        // Measure creation alone. Jobs above are already running, including preparation.
        const results = await Promise.allSettled(requests);
        const created = results.filter((result) => result.status === 'fulfilled').length;
        const elapsedTime = Date.now() - startTime;
        SFPLogger.log(
            `Created ${COLOR_SUCCESS(created)} of ${pool.to_allocate} successfully with ${COLOR_ERROR(
                results.length - created
            )} failures in ${COLOR_KEY_MESSAGE(getFormattedTime(elapsedTime))}`
        );
        SFPStatsSender.logElapsedTime('pool.scratchorg.creation.time', elapsedTime, { pool: pool.tag });

        const completed = await Promise.all(jobs);
        return completed.filter((org): org is ScratchOrg => !!org);

        function addDescriptionToScratchOrg(pool: PoolConfig) {

            const configClonePath = path.join('.sfpowerscripts','scratchorg-configs',`${ makeFileId(8)}.json`);
            fs.mkdirpSync('.sfpowerscripts/scratchorg-configs');
            fs.copyFileSync(pool.configFilePath,configClonePath);

            const scratchOrgDefn = fs.readJSONSync(configClonePath);
            if (!scratchOrgDefn.description)
                scratchOrgDefn.description = JSON.stringify({
                    requestedBy: 'sfp',
                    pool: pool.tag,
                    requestedAt: new Date().toISOString(),
                });
            else
                scratchOrgDefn.description = scratchOrgDefn.description.concat(
                    ' ',
                    JSON.stringify({
                        requestedBy: 'sfp',
                        pool: pool.tag,
                        requestedAt: new Date().toISOString(),
                    })
                );
            fs.writeJSONSync(configClonePath, scratchOrgDefn, { spaces: 4 });
            pool.configFilePath = configClonePath;
        }

        function makeFileId(length): string {
            let result = '';
            const characters =
                'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
            const charactersLength = characters.length;
            for (let i = 0; i < length; i++) {
                result += characters.charAt(Math.floor(Math.random() * charactersLength));
            }
            return result;
        }
    }

    private async verifyOrg(org: ScratchOrg): Promise<void> {
        const details = await retry(() => new OrgDetailsFetcher(org.username).getOrgDetails(), {
            retries: 3,
            minTimeout: 2000,
        });
        if (details.status === 'Deleted') throw new Error('Scratch org has been deleted');

        // Some creation responses omit the ScratchOrgInfo Id.
        org.orgId = org.orgId.slice(0, 15);
        if (!org.recordId) await this.scratchOrgInfoFetcher.getScratchOrgRecordId([org]);
    }

    private async prepareOrg(org: ScratchOrg): Promise<ScratchOrg | undefined> {
        try {
            if (!this.pool.snapshotPool) {
                await this.scratchOrgInfoAssigner.queueScratchOrgInfo({
                    Id: org.recordId,
                    Pooltag__c: this.pool.tag,
                    Password__c: org.password,
                    SfdxAuthUrl__c: org.sfdxAuthUrl,
                    Allocation_status__c: 'In Progress',
                });
            }
            await this.preparationLimiter.schedule(() => this.scriptExecutor(org));
        } catch (error) {
            SFPStatsSender.logCount('prepare.org.failed');
            if (error instanceof UnconfirmedAvailabilityError) {
                SFPLogger.log(
                    `Unable to confirm availability of ${org.username}. Check its Dev Hub record before cleanup.`,
                    LoggerLevel.ERROR
                );
                return;
            }
            org.isScriptExecuted = false;
            org.failureMessage = error.message;
        }
        return org;
    }

    private async fetchScratchOrgsFromSnapshotPool(
        pool: PoolConfig,
        scratchOrgInfoFetcher: ScratchOrgInfoFetcher,
        scratchOrgInfoAssigner: ScratchOrgInfoAssigner
    ) {
        //Generate Scratch Orgs
        SFPLogger.log(
            COLOR_KEY_MESSAGE(`Fetching Scratch Orgs from snapshot pool ${this.pool.snapshotPool}`),
            LoggerLevel.INFO
        );

        let scratchOrgs = (await new PoolFetchImpl(
            this.hubOrg,
            this.pool.snapshotPool,
            false,
            true,
            undefined,
            undefined,
            undefined,
            true,
            this.pool.to_allocate
        ).execute()) as ScratchOrg[];
        scratchOrgs = await scratchOrgInfoFetcher.getScratchOrgRecordId(scratchOrgs);

        const scratchOrgInprogress = [];

        if (scratchOrgs && scratchOrgs.length > 0) {
            scratchOrgs.forEach((scratchOrg) => {
                scratchOrgInprogress.push({
                    Id: scratchOrg.recordId,
                    Pooltag__c: this.pool.tag,
                    Password__c: scratchOrg.password,
                    SfdxAuthUrl__c: scratchOrg.sfdxAuthUrl,
                    Allocation_status__c: 'In Progress',
                });
            });

            if (scratchOrgInprogress.length > 0) {
                //set pool tag
                await scratchOrgInfoAssigner.setScratchOrgInfo(scratchOrgInprogress);
            }
            return scratchOrgs;
        } else {
            throw new Error('No scratch orgs were found to be fetched');
        }
    }

    private async finalizeGeneratedScratchOrgs(
        pool: PoolConfig,
        scratchOrgOperator: ScratchOrgOperator,
        scratchOrgInfoFetcher: ScratchOrgInfoFetcher
    ) {
        pool.failedToCreate = pool.to_allocate - pool.scratchOrgs.length;
        for (let i = pool.scratchOrgs.length - 1; i >= 0; i--) {
            const scratchOrg = pool.scratchOrgs[i];
            if (scratchOrg.isScriptExecuted) {
                continue;
            }

            SFPLogger.log(
                `Failed to prepare ${scratchOrg.username} with alias ${scratchOrg.alias} due to ${scratchOrg.failureMessage}`,
                LoggerLevel.ERROR
            );

            try {
                //Delete scratchorgs that failed to execute script

                const activeScratchOrgRecordId = await scratchOrgInfoFetcher.getActiveScratchOrgRecordIdGivenScratchOrg(
                    scratchOrg.orgId
                );

                await scratchOrgOperator.delete([activeScratchOrgRecordId]);
                console.log(`Succesfully deleted scratchorg ${scratchOrg.username}`);
            } catch (error) {
                SFPLogger.log(
                    `Unable to delete the scratchorg ${scratchOrg.username}.. due to\n` + error,
                    LoggerLevel.ERROR
                );
            }

            pool.failedToCreate += 1;
            pool.scratchOrgs.splice(i, 1);
        }
        return pool;
    }

    private async scriptExecutor(scratchOrg: ScratchOrg): Promise<void> {
        SFPLogger.log(
            `Executing Preparation Job ${scratchOrg.alias} with username: ${scratchOrg.username}`,
            LoggerLevel.INFO
        );

        const startTime = Date.now();
        const result = await this.poolScriptExecutor.execute(scratchOrg, this.hubOrg, this.logLevel);

        if (result.isOk()) {
            await this.scratchOrgInfoAssigner.queueScratchOrgInfo({
                Id: scratchOrg.recordId,
                Allocation_status__c: 'Available',
            });
            scratchOrg.isScriptExecuted = true;
            SFPStatsSender.logCount('prepare.org.succeeded');
            SFPStatsSender.logElapsedTime('prepare.org.singlejob.elapsed_time', Date.now() - startTime, {
                poolname: this.pool.tag,
            });
        } else {
            scratchOrg.isScriptExecuted = false;
            scratchOrg.failureMessage = result.error.message;
            SFPStatsSender.logCount('prepare.org.failed');
        }
    }
}

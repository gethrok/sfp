import { Org } from '@salesforce/core';
import { ok, err, Result } from 'neverthrow';
import { LoggerLevel } from '@flxbl-io/sfp-logger';
import PoolCreateImpl from '../../../src/core/scratchorg/pool/PoolCreateImpl';
import PoolFetchImpl from '../../../src/core/scratchorg/pool/PoolFetchImpl';
import { PoolConfig } from '../../../src/core/scratchorg/pool/PoolConfig';
import { PoolError, PoolErrorCodes } from '../../../src/core/scratchorg/pool/PoolError';
import PoolJobExecutor from '../../../src/core/scratchorg/pool/PoolJobExecutor';
import ScratchOrgOperator from '../../../src/core/scratchorg/ScratchOrgOperator';
import ScratchOrgInfoFetcher from '../../../src/core/scratchorg/pool/services/fetchers/ScratchOrgInfoFetcher';
import PreRequisiteCheck from '../../../src/core/scratchorg/pool/prequisitecheck/PreRequisiteCheck';
import OrgDetailsFetcher from '../../../src/core/org/OrgDetailsFetcher';

jest.mock('rimraf', () => ({ sync: jest.fn() }));
jest.mock('fs-extra', () => ({
    ...jest.requireActual('fs-extra'),
    mkdirpSync: jest.fn(),
    copyFileSync: jest.fn(),
    readJSONSync: () => ({}),
    writeJSONSync: jest.fn(),
}));
jest.mock('async-retry', () => (fn, options) => jest.requireActual('async-retry')(fn, { ...options, minTimeout: 1 }));
jest.mock('../../../src/core/stats/SFPStatsSender', () => ({ logCount: jest.fn(), logElapsedTime: jest.fn() }));
jest.mock('../../../src/core/scratchorg/pool/PoolFetchImpl', () => class { async execute() {} });
jest.mock('../../../src/core/org/OrgDetailsFetcher', () => class { async getOrgDetails() {} });
jest.mock('../../../src/core/scratchorg/ScratchOrgOperator', () => class { async create() {} async delete() {} });

const org = (alias: string) => ({ alias, username: alias, orgId: alias, recordId: 'id-' + alias });
const active = { status: 'Active' } as Awaited<ReturnType<OrgDetailsFetcher['getOrgDetails']>>;
const update = jest.fn();
const execute = jest.fn();
const hub = {
    refreshAuth: jest.fn(),
    getConnection: () => ({
        retrieveMaxApiVersion: jest.fn(),
        request: async () => ({ ActiveScratchOrgs: { Remaining: 10 } }),
        query: async () => ({ totalSize: 0 }),
        update,
    }),
} as unknown as Org;

function run(maxAllocation: number, snapshotPool?: string) {
    const pool = { tag: 'test', maxAllocation, batchSize: 2, snapshotPool } as PoolConfig;
    const job = { execute } as unknown as PoolJobExecutor;
    return new PoolCreateImpl(hub, pool, job, LoggerLevel.INFO).execute() as Promise<Result<PoolConfig, PoolError>>;
}

beforeEach(() => {
    jest.spyOn(PreRequisiteCheck.prototype, 'checkForPrerequisites').mockResolvedValue();
    jest.spyOn(ScratchOrgOperator.prototype, 'create').mockImplementation(async (alias) => org(alias));
    jest.spyOn(ScratchOrgOperator.prototype, 'delete').mockResolvedValue();
    jest.spyOn(ScratchOrgInfoFetcher.prototype, 'getActiveScratchOrgRecordIdGivenScratchOrg').mockImplementation(
        async (id) => 'active-' + id
    );
    jest.spyOn(OrgDetailsFetcher.prototype, 'getOrgDetails').mockResolvedValue(active);
    update.mockReset().mockImplementation(async (_, records) => records.map(() => ({ success: true })));
    execute.mockReset().mockResolvedValue(ok({}));
});

afterEach(() => jest.restoreAllMocks());

it('prepares a verified org while another request and another verification are pending', async () => {
    let finishCreation: () => void;
    let finishVerification: () => void;
    const creating = new Promise<void>((resolve) => (finishCreation = resolve));
    const verifying = new Promise<void>((resolve) => (finishVerification = resolve));
    jest.mocked(ScratchOrgOperator.prototype.create).mockImplementationOnce(async (alias) => {
        await creating;
        return org(alias);
    });
    jest.mocked(OrgDetailsFetcher.prototype.getOrgDetails).mockImplementationOnce(async () => {
        await verifying;
        return active;
    });
    execute.mockImplementationOnce(async () => {
        finishCreation();
        finishVerification();
        return ok({});
    });

    const result = await run(3);
    expect(execute.mock.calls[0][0].alias).toBe('SO3');
    expect(result._unsafeUnwrap().scratchOrgs.map((item) => item.alias)).toEqual(['SO1', 'SO2', 'SO3']);
});

it('batches both transitions and retries only the failed row before cleaning it up', async () => {
    update.mockImplementation(async (_, records) => records.map(({ Id, Allocation_status__c }) => ({
        success: Id !== 'id-SO2' || Allocation_status__c !== 'Available',
    })));
    const result = (await run(2))._unsafeUnwrap();
    expect(update.mock.calls.map(([, records]) => records.map((r) => [r.Id, r.Allocation_status__c]))).toEqual([
        [['id-SO1', 'In Progress'], ['id-SO2', 'In Progress']],
        [['id-SO1', 'Available'], ['id-SO2', 'Available']],
        ...Array(3).fill([['id-SO2', 'Available']]),
    ]);
    expect(result.failedToCreate).toBe(1);
    expect(result.scratchOrgs.map((item) => item.alias)).toEqual(['SO1']);
    expect(ScratchOrgOperator.prototype.delete).toHaveBeenCalledWith(['active-SO2']);
});

it('excludes failed requests and deleted orgs, and never publishes failed jobs', async () => {
    jest.mocked(ScratchOrgOperator.prototype.create).mockRejectedValueOnce(new Error('timeout'));
    jest.mocked(OrgDetailsFetcher.prototype.getOrgDetails).mockResolvedValueOnce({ ...active, status: 'Deleted' });
    execute.mockResolvedValueOnce(err({ message: 'deploy failed' }));
    const result = await run(3);
    expect(result._unsafeUnwrapErr()).toMatchObject({ failed: 3, errorCode: PoolErrorCodes.UnableToProvisionAny });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][1]).toEqual([expect.objectContaining({ Allocation_status__c: 'In Progress' })]);
});

it('prepares snapshot orgs only once without requesting new orgs', async () => {
    jest.spyOn(PoolFetchImpl.prototype, 'execute').mockResolvedValue([org('snapshot')]);
    jest.spyOn(ScratchOrgInfoFetcher.prototype, 'getScratchOrgRecordId').mockImplementation(async (items) => items);
    const result = (await run(1, 'source'))._unsafeUnwrap();
    expect(result.scratchOrgs).toHaveLength(1);
    expect(ScratchOrgOperator.prototype.create).not.toHaveBeenCalled();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(update.mock.calls.map(([, records]) => records[0].Allocation_status__c)).toEqual(['In Progress', 'Available']);
});

it('does not republish or delete an org when the availability response is lost', async () => {
    update.mockResolvedValueOnce([{ success: true }]).mockRejectedValueOnce(new Error('connection lost'));
    const result = await run(1);
    expect(result._unsafeUnwrapErr()).toMatchObject({ failed: 1 });
    expect(update).toHaveBeenCalledTimes(2);
    expect(ScratchOrgOperator.prototype.delete).not.toHaveBeenCalled();
});

it('looks up missing record IDs and waits for registration before starting a job', async () => {
    jest.mocked(ScratchOrgOperator.prototype.create).mockResolvedValueOnce({ ...org('SO1'), recordId: undefined });
    const lookup = jest.spyOn(ScratchOrgInfoFetcher.prototype, 'getScratchOrgRecordId').mockImplementation(async (items) => {
        items[0].recordId = 'from-query';
        return items;
    });
    update.mockImplementation(async (_, records) => records.map(({ Id }) => ({ success: Id !== 'from-query' })));
    const result = (await run(2))._unsafeUnwrap();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(result.scratchOrgs.map((item) => item.alias)).toEqual(['SO2']);
    expect(result.failedToCreate).toBe(1);
});

it('limits each stage to batchSize', async () => {
    const peak = { create: 0, verify: 0, prepare: 0 };
    const running = { ...peak };
    async function track(stage: keyof typeof peak) {
        peak[stage] = Math.max(peak[stage], ++running[stage]);
        await new Promise((resolve) => setTimeout(resolve, 40));
        running[stage]--;
    }
    jest.mocked(ScratchOrgOperator.prototype.create).mockImplementation(async (alias) => {
        await track('create');
        return org(alias);
    });
    jest.mocked(OrgDetailsFetcher.prototype.getOrgDetails).mockImplementation(async () => {
        await track('verify');
        return active;
    });
    execute.mockImplementation(async () => {
        await track('prepare');
        return ok({});
    });
    expect((await run(5))._unsafeUnwrap().scratchOrgs).toHaveLength(5);
    expect(peak).toEqual({ create: 2, verify: 2, prepare: 2 });
});

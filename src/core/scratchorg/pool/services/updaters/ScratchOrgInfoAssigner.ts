import { Org } from '@salesforce/core';
import Bottleneck from 'bottleneck';
import ScratchOrgInfoFetcher from '../fetchers/ScratchOrgInfoFetcher';
import ObjectCRUDHelper from '../../../../utils/ObjectCRUDHelper';

const retry = require('async-retry');

export class UnconfirmedAvailabilityError extends Error {}

interface PendingUpdate {
    record: { Id: string; Allocation_status__c: 'In Progress' | 'Available'; [field: string]: string };
    resolve: () => void;
    reject: (error: Error) => void;
}

export default class ScratchOrgInfoAssigner {
    // Flush sparse arrivals promptly and stay within the sObject collection limit.
    private readonly updates = new Bottleneck.Batcher({ maxSize: 200, maxTime: 100 });

    constructor(private hubOrg: Org) {
        this.updates.on('batch', (batch: PendingUpdate[]) => this.flushUpdates(batch));
    }

    public queueScratchOrgInfo(record: PendingUpdate['record']): Promise<void> {
        // Batcher.add resolves on dispatch. Each caller needs its own save result.
        return new Promise((resolve, reject) => {
            this.updates.add({ record, resolve, reject });
        });
    }

    private async flushUpdates(pending: PendingUpdate[]): Promise<void> {
        try {
            await retry(
                async () => {
                    const results = await this.hubOrg
                        .getConnection()
                        .update(
                            'ScratchOrgInfo',
                            pending.map(({ record }) => record),
                            { allOrNone: false }
                        )
                        .catch((error) => {
                            // A lost response can mean a successful publication. Avoid overwriting a later allocation.
                            pending = pending.filter(({ record, reject }) => {
                                if (record.Allocation_status__c !== 'Available') return true;
                                reject(new UnconfirmedAvailabilityError('No confirmation from Dev Hub'));
                                return false;
                            });
                            if (pending.length) throw error;
                            return [];
                        });

                    // Retry only failed rows. An available org may already have been fetched.
                    pending = pending.filter((update, index) => {
                        if (!results[index]?.success) return true;
                        update.resolve();
                        return false;
                    });
                    if (pending.length) throw new Error('Unable to update scratch org records in the pool');
                },
                { retries: 3, minTimeout: 2000 }
            );
        } catch (error) {
            for (const update of pending) update.reject(error);
        }
    }

    public async setScratchOrgInfo(soInfo: any): Promise<boolean> {
        let hubConn = this.hubOrg.getConnection();
        let result =  await ObjectCRUDHelper.updateRecord(hubConn,'ScratchOrgInfo',soInfo);
        if(result) return true;
    }

    public async setScratchOrgStatus(username: string, status: 'Allocate' | 'InProgress' | 'Return'): Promise<boolean> {
        let scratchOrgId = await new ScratchOrgInfoFetcher(this.hubOrg).getScratchOrgInfoIdGivenUserName(username);

        return this.setScratchOrgInfo({
            Id: scratchOrgId,
            Allocation_status__c: status,
        });
    }
}

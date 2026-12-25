import { Connection } from '@salesforce/core';
import { retryRead } from '../utils/NetworkRetry';

export default class QueryHelper {
    static async query<T>(query: string, conn: Connection, isTooling: boolean): Promise<T[]> {
        return retryRead(async () => {
            const result = isTooling ? await conn.tooling.query(query) : await conn.query(query);
            return result.records as T[];
        });
    }
}

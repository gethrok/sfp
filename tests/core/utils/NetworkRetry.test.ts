import { Duration } from '@salesforce/kit';
import { VoidLogger } from '@flxbl-io/sfp-logger';
import DeploySourceToOrgImpl from '../../../src/core/deployers/DeploySourceToOrgImpl';
import QueryHelper from '../../../src/core/queryHelper/QueryHelper';
import { pollTransfer, retryRead } from '../../../src/core/utils/NetworkRetry';
import * as timer from '../../../src/core/utils/Delay';

describe('Salesforce network retries', () => {
    const original = process.env.SFP_NETWORK_RETRIES;
    beforeEach(() => {
        delete process.env.SFP_NETWORK_RETRIES;
        jest.spyOn(timer, 'delay').mockResolvedValue(undefined);
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        jest.spyOn(Math, 'random').mockReturnValue(0);
    });
    afterEach(() => {
        jest.restoreAllMocks();
        if (original === undefined) delete process.env.SFP_NETWORK_RETRIES;
        else process.env.SFP_NETWORK_RETRIES = original;
    });

    it('backs off on transient read errors including wrapped socket errors', async () => {
        const query = jest.fn().mockRejectedValueOnce({ cause: { code: 'EAI_AGAIN' } })
            .mockRejectedValueOnce({ response: { status: 503 } })
            .mockResolvedValue({ records: [42] });
        await expect(QueryHelper.query('SELECT Id FROM Account', { query } as any, false)).resolves.toEqual([42]);
        expect(timer.delay).toHaveBeenNthCalledWith(1, 500);
        expect(timer.delay).toHaveBeenNthCalledWith(2, 1000);
    });

    it.each([new Error('INVALID_FIELD'), { statusCode: 401 }, { code: 'CERT_HAS_EXPIRED' }])(
        'fails immediately for permanent errors %p', async error => {
            const read = jest.fn().mockRejectedValue(error);
            await expect(retryRead(read)).rejects.toBe(error);
            expect(read).toHaveBeenCalledTimes(1);
        });

    it('honors Retry-After or stops when the requested delay exceeds the cap', async () => {
        const read = jest.fn().mockRejectedValueOnce({ status: 429, headers: { 'retry-after': '5' } })
            .mockRejectedValue({ status: 429, headers: { 'retry-after': '60' } });
        await expect(retryRead(read)).rejects.toMatchObject({ status: 429 });
        expect(timer.delay).toHaveBeenCalledTimes(1);
        expect(timer.delay).toHaveBeenCalledWith(5000);
    });

    it.each([0, 2, 3])('honors a budget of %i retries and preserves the last failure', async count => {
        process.env.SFP_NETWORK_RETRIES = String(count);
        const error = new Error('socket hang up');
        const read = jest.fn().mockRejectedValue(error);
        await expect(retryRead(read)).rejects.toBe(error);
        expect(read).toHaveBeenCalledTimes(count + 1);
    });

    it('resumes status checks without repeating a deployment or resetting its timeout', async () => {
        const now = jest.spyOn(Date, 'now').mockReturnValue(0);
        const pollStatus = jest.fn().mockImplementationOnce(async () => {
            now.mockReturnValue(10000);
            throw new Error('Metadata transfer failed: ECONNRESET');
        }).mockResolvedValue('done');
        const deploy = jest.fn().mockResolvedValue({ id: 'existing', onUpdate: jest.fn(), onFinish: jest.fn(), pollStatus });
        const executor = new DeploySourceToOrgImpl({ getConnection: jest.fn(), getUsername: jest.fn() } as any,
            '.', { deploy } as any, { waitTime: '60' } as any, new VoidLogger());
        await expect(executor['deploy']({ deploy } as any)).resolves.toBe('done');
        expect(deploy).toHaveBeenCalledTimes(1);
        expect(pollStatus.mock.calls[1][0].timeout.milliseconds).toBe(3590000);
        deploy.mockRejectedValue(new Error('ECONNRESET'));
        await expect(executor['deploy']({ deploy } as any)).rejects.toThrow('ECONNRESET');
        expect(deploy).toHaveBeenCalledTimes(2);
    });

    it('keeps the original deadline when there is no time for another poll', async () => {
        const pollStatus = jest.fn().mockRejectedValue(new Error('read ETIMEDOUT'));
        await expect(pollTransfer({ pollStatus }, Duration.milliseconds(100))).rejects.toThrow('ETIMEDOUT');
        expect(timer.delay).not.toHaveBeenCalled();
    });
});

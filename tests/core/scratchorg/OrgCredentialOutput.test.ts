import { ux } from '@oclif/core';
import SFPLogger, { LoggerLevel } from '@flxbl-io/sfp-logger';
import Fetch from '../../../src/commands/pool/fetch';
import SFPOrg from '../../../src/core/org/SFPOrg';
import PoolFetchImpl from '../../../src/core/scratchorg/pool/PoolFetchImpl';
import FileOutputHandler from '../../../src/outputs/FileOutputHandler';
import OrgInfoDisplayer from '../../../src/ui/OrgInfoDisplayer';

describe('org credential output', () => {
    const scratchOrg = {
        Id: 'pool-record',
        orgId: 'org-id',
        username: 'scratch@example.com',
        loginURL: 'https://test.salesforce.com',
        password: 'scratch-password',
        accessToken: 'access-token',
        sfdxAuthUrl: 'force://refresh-token@test.salesforce.com',
    };
    const originalLogLevel = SFPLogger.logLevel;

    afterEach(() => {
        jest.restoreAllMocks();
        SFPLogger.logLevel = originalLogLevel;
    });

    it.each([true, false])('omits credentials from pool fetch output (json=%s)', async (json) => {
        jest.spyOn(PoolFetchImpl.prototype, 'execute').mockResolvedValue(scratchOrg);
        jest.spyOn(SFPLogger, 'log').mockImplementation(() => undefined);
        const stdout = jest.spyOn(ux, 'stdout').mockImplementation(() => undefined);

        const command: Fetch = Object.assign(Object.create(Fetch.prototype), {
            flags: { json, tag: 'core', nosourcetracking: true },
            hubOrg: {
                refreshAuth: jest.fn(),
                getOrgId: () => 'hub-id',
                getConnection: () => ({ retrieveMaxApiVersion: async () => '68.0' }),
            },
            displayOrgContents: jest.fn(),
        });

        const result = await command.execute();
        expect(result).toMatchObject({ Id: scratchOrg.Id, username: scratchOrg.username, orgId: scratchOrg.orgId });
        const output = JSON.stringify({ result, stdout: stdout.mock.calls });
        expect(output).not.toContain(scratchOrg.password);
        expect(output).not.toContain(scratchOrg.accessToken);
        expect(output).not.toContain(scratchOrg.sfdxAuthUrl);
        if (!json) {
            expect(JSON.stringify(stdout.mock.calls)).toContain(scratchOrg.username);
        }
    });

    it('uses only ordinary org details in validation logs and Markdown', () => {
        const log = jest.spyOn(SFPLogger, 'log').mockImplementation(() => undefined);
        const file = { writeOutput: jest.fn(), appendOutput: jest.fn() };
        jest.spyOn(FileOutputHandler, 'getInstance').mockReturnValue(file as unknown as FileOutputHandler);
        const getOrgFrontDoorUrl = jest.fn(() => 'https://test.salesforce.com/secur/frontdoor.jsp?sid=access-token');
        const org = {
            getOrgId: () => scratchOrg.orgId,
            getUsername: () => scratchOrg.username,
            getConnection: () => ({
                instanceUrl: scratchOrg.loginURL,
                getAuthInfo: () => ({ getOrgFrontDoorUrl }),
            }),
        } as unknown as SFPOrg;

        OrgInfoDisplayer.printScratchOrgInfo(scratchOrg);
        OrgInfoDisplayer.writeScratchOrgInfoToMarkDown(scratchOrg);
        OrgInfoDisplayer.printOrgInfo(org);
        OrgInfoDisplayer.writeOrgInfoToMarkDown(org);

        const output = JSON.stringify([log.mock.calls, file.writeOutput.mock.calls, file.appendOutput.mock.calls]);
        expect(output).toContain(scratchOrg.username);
        expect(output).toContain(scratchOrg.loginURL);
        expect(output).not.toContain(scratchOrg.password);
        expect(output).not.toContain(scratchOrg.sfdxAuthUrl);
        expect(output).not.toContain(scratchOrg.accessToken);
        expect(getOrgFrontDoorUrl).not.toHaveBeenCalled();
    });
});

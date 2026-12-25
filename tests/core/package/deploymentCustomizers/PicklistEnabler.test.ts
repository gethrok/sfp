import { VoidLogger } from '@flxbl-io/sfp-logger';
import { ComponentSet } from '@salesforce/source-deploy-retrieve';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import PicklistEnabler from '../../../../src/core/package/deploymentCustomizers/PicklistEnabler';
import { InstallPackage } from '../../../../src/core/package/packageInstallers/InstallPackage';

describe('picklist installation from an extracted package', () => {
    const original = process.cwd();
    const settings = [{ valueName: '30%', controllingFieldValue: ['A', 'B'] }];
    let root: string;
    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'sfp-picklist-'));
        process.chdir(root);
    });
    afterEach(() => {
        process.chdir(original);
        fs.removeSync(root);
    });

    async function run(sourceSettings: string, oldName = 'old%', oldSettings = settings) {
        const projectDirectory = '.sfpowerscripts/unzippedArtifacts/demo';
        const installer = Object.assign(Object.create(InstallPackage.prototype), {
            packageDescriptor: {}, sfpPackage: { projectDirectory, packageDirectory: 'pkg' },
        });
        fs.outputFileSync(path.join(projectDirectory, 'pkg/main/default/objects/Account/fields/Deal__c.field-meta.xml'),
            `<CustomField xmlns="http://soap.sforce.com/2006/04/metadata">
              <fullName>Deal__c</fullName><type>Picklist</type>
              <valueSet><valueSetDefinition><value><fullName>30%</fullName><default>false</default>
              <label>30%</label></value></valueSetDefinition>${sourceSettings}</valueSet>
            </CustomField>`);
        const directory = installer.getDeploymentComponentDirectory();
        expect(path.isAbsolute(directory)).toBe(true);
        const valueSet = { valueSettings: oldSettings, valueSetDefinition: {
            value: [{ valueName: oldName, label: oldName, default: false }],
        } };
        const update = jest.fn().mockResolvedValue({ success: true });
        const tooling = {
            query: async () => ({ records: [{ attributes: { url: 'Account.Deal' } }] }),
            sobject: () => ({ find: async () => [{ Id: 'field', Metadata: { valueSet } }], update }),
        };
        await new PicklistEnabler().execute(installer.sfpPackage, ComponentSet.fromSource(directory),
            { getConnection: () => ({ tooling }) } as any, new VoidLogger(), {} as any);
        return { update, valueSet };
    }

    it('handles literal percent signs and preserves existing mappings when XML omits them', async () => {
        const { update, valueSet } = await run('');
        expect(update).toHaveBeenCalledTimes(1);
        expect(valueSet.valueSettings).toEqual(settings);
        expect(valueSet.valueSetDefinition.value).toEqual([{ fullName: '30%', label: '30%', default: 'false' }]);
    });

    it('applies a mapping-only change and wraps a single controlling value in an array', async () => {
        const { update, valueSet } = await run(
            '<valueSettings><controllingFieldValue>C</controllingFieldValue><valueName>30%</valueName></valueSettings>', '30%');
        expect(update).toHaveBeenCalledTimes(1);
        expect(valueSet.valueSettings).toEqual([{ valueName: '30%', controllingFieldValue: ['C'] }]);
    });

    it('skips unchanged mappings even when the XML order differs', async () => {
        const { update } = await run('<valueSettings><controllingFieldValue>B</controllingFieldValue>' +
            '<controllingFieldValue>A</controllingFieldValue><valueName>30%</valueName></valueSettings>', '30%');
        expect(update).not.toHaveBeenCalled();
    });
});

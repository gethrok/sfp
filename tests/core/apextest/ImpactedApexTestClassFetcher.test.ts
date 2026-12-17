import ApexLink from '@flxbl-io/apexlink/lib/ApexDepedencyCheckImpl';
import { ConsoleLogger } from '@flxbl-io/sfp-logger';
import ImpactedApexTestClassFetcher from '../../../src/core/apextest/ImpactedApexTestClassFetcher';
import SfpPackage, { PackageType } from '../../../src/core/package/SfpPackage';

describe('diff package test selection', () => {
    const tests = ['BillingTest', 'PricingTest'];

    function select(type = 'ApexClass', available = tests, skipTesting = false) {
        const pkg = Object.assign(new SfpPackage(), {
            package_name: 'billing',
            package_type: PackageType.Diff,
            packageDirectory: 'billing',
            packageDescriptor: { skipTesting },
            apexTestClassses: available,
        });
        return new ImpactedApexTestClassFetcher(
            pkg, [{ id: '1', package: 'billing', fullName: 'Billing', type }], new ConsoleLogger()
        ).getImpactedTestClasses();
    }

    afterEach(() => jest.restoreAllMocks());

    it('returns all package tests when analysis throws', async () => {
        jest.spyOn(ApexLink.prototype, 'execute').mockRejectedValue(new Error('analysis failed'));
        await expect(select()).resolves.toEqual(tests);
    });

    it('falls back after both dependency lookups return empty for changed Apex', async () => {
        const analyze = jest.spyOn(ApexLink.prototype, 'execute').mockResolvedValue({ dependencies: [] });
        await expect(select('ApexTrigger')).resolves.toEqual(tests);
        expect(analyze).toHaveBeenCalledTimes(2);
    });

    it('preserves a successful retry and a legitimate empty selection', async () => {
        jest.spyOn(ApexLink.prototype, 'execute')
            .mockResolvedValueOnce({ dependencies: [] })
            .mockResolvedValueOnce({ dependencies: [{ name: 'BillingTest', dependencies: ['Billing'] }] })
            .mockResolvedValueOnce({ dependencies: [{ name: 'PricingTest', dependencies: ['Pricing'] }] });
        await expect(select()).resolves.toEqual(['BillingTest']);
        await expect(select()).resolves.toEqual([]);
    });

    it('fails when changed Apex cannot be analyzed and there is no fallback, respecting explicit skips', async () => {
        jest.spyOn(ApexLink.prototype, 'execute').mockRejectedValue(new Error('analysis failed'));
        await expect(select('ApexClass', [])).rejects.toThrow('no package tests are available');
        await expect(select('ApexClass', [], true)).resolves.toEqual([]);
        await expect(select('CustomField', [])).resolves.toEqual([]);
    });
});

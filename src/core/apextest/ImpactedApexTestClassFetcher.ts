import * as _ from 'lodash';
import ApexDepedencyCheckImpl from "@flxbl-io/apexlink/lib/ApexDepedencyCheckImpl"
import Component from '../dependency/Component';
import SFPLogger, { COLOR_KEY_MESSAGE, COLOR_WARNING, Logger, LoggerLevel } from '@flxbl-io/sfp-logger';
import SfpPackage, { PackageType } from '../package/SfpPackage';
import path from 'path';

export default class ImpactedApexTestClassFetcher {
    public constructor(
        private sfpPackage: SfpPackage,
        private changedComponents: Component[],
        private logger: Logger,
        private loglevel?: LoggerLevel
    ) {}

    public async getImpactedTestClasses(): Promise<string[]> {
        const changes = this.changedComponents.filter(component => component.package === this.sfpPackage.packageName);
        const hasChangedApex = changes.some(component => component.type === 'ApexClass' || component.type === 'ApexTrigger');
        try {
            return await this.selectTests(changes, hasChangedApex);
        } catch (error) {
            const tests = this.sfpPackage.apexTestClassses ?? [];
            if (hasChangedApex && !tests.length && !this.sfpPackage.packageDescriptor?.skipTesting) {
                throw new Error(
                    `Unable to analyze changed Apex in ${this.sfpPackage.packageName} and no package tests are available: ${error}`
                );
            }
            SFPLogger.log(
                `Unable to compute impacted test classes, defaulting to all test classes due to error ${error}`,
                LoggerLevel.ERROR,
                this.logger
            );
            return tests;
        }
    }

    private async selectTests(changes: Component[], hasChangedApex: boolean): Promise<string[]> {
        let invalidatedClasses: string[] = [];
        SFPLogger.log('Computing impacted Apex classes and associated tests', LoggerLevel.INFO, this.logger);
        SFPLogger.log(`Changed components ${JSON.stringify(changes)}`, LoggerLevel.INFO, this.logger);

        const directory = path.join(this.sfpPackage.workingDirectory, this.sfpPackage.packageDirectory);
        let dependencies = (await new ApexDepedencyCheckImpl(this.logger, directory).execute()).dependencies;
        if (dependencies.length === 0) {
            SFPLogger.log('No dependencies found, retrying ApexLink at project level', LoggerLevel.INFO, this.logger);
            dependencies = (await new ApexDepedencyCheckImpl(this.logger, this.sfpPackage.workingDirectory).execute()).dependencies;
            if (dependencies.length === 0 && hasChangedApex) {
                throw new Error('ApexLink returned no dependencies after retrying');
            }
        }

        SFPLogger.log(`Dependencies: ${JSON.stringify(dependencies)}`, LoggerLevel.INFO,this.logger);

        //compute invalidated apex classes
        for (const changedComponent of changes) {
            //If the component is a permset or profile, add every test class
            //There is a change in security model, add all test classes as invalidated
            // Temoorarily disabled this check as it is not working as expected
            if (this.sfpPackage.packageType != PackageType.Diff && _.includes(['Profile', 'PermissionSet', 'SharingRules'], changedComponent.type)) {
                SFPLogger.log(
                    COLOR_WARNING(`Change in Security Model, pushing all test classes through`),
                    LoggerLevel.INFO,
                    this.logger
                );
                invalidatedClasses = invalidatedClasses.concat(this.sfpPackage.apexTestClassses);
                break;
            }

            for (const apexClass of dependencies) {
                // push any apex class or test class that is changed, which would then get filtered during subsequent matching with test class
                if (apexClass.name == changedComponent.fullName) invalidatedClasses.push(apexClass.name);

                // push any apex class or test class who is dependent on the changed entity
                for (const dependsOn of apexClass.dependencies) {
                    if (changedComponent.fullName == dependsOn) invalidatedClasses.push(apexClass.name);
                }
            }
        }

        SFPLogger.log(`Impacted classes: ${COLOR_KEY_MESSAGE(invalidatedClasses)}`, LoggerLevel.INFO, this.logger);
        //Filter all apex classes by means of whats is detected in test classes list
        const invalidatedTestClasses = _.intersection(invalidatedClasses, this.sfpPackage.apexTestClassses);
        SFPLogger.log(
            `Impacted test classes: ${COLOR_KEY_MESSAGE(invalidatedTestClasses)}`,
            LoggerLevel.INFO,
            this.logger
        );
        return invalidatedTestClasses;
    }
}

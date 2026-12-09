import path from 'path';
import * as fs from 'fs-extra';
import * as yaml from 'js-yaml';
import { ComponentSet, registry } from '@salesforce/source-deploy-retrieve';
import SfpPackage, { PackageType } from '../SfpPackage';
import { PackageAnalyzer } from './PackageAnalyzer';
import SFPLogger, { Logger, LoggerLevel } from '@flxbl-io/sfp-logger';

export default class FHTAnalyser implements PackageAnalyzer {
   
   public getName() {
       return "Field History Tracking Analyzer"
    }

    

    public async analyze(
        sfpPackage: SfpPackage,
        componentSet: ComponentSet,
        logger: Logger,
        packageDirectory?: string
    ): Promise<SfpPackage> {
        let fhtFields: Record<string, string[]> = {};
        try {
            const directory = packageDirectory ?? path.join(
                sfpPackage.workingDirectory || sfpPackage.projectDirectory || '',
                sfpPackage.packageDirectory
            );
            const yamlPath = path.join(directory, 'postDeploy', 'history-tracking.yml');
            const configuredFields = fs.existsSync(yamlPath)
                ? (yaml.load(fs.readFileSync(yamlPath, 'utf8')) ?? {}) as Record<string, string[]>
                : {};

            fhtFields = await this.addFieldsFromComponentSet(configuredFields, componentSet);
        } catch (error) {
            SFPLogger.log(`Unable to process Field History Tracking due to ${error.message}`, LoggerLevel.TRACE, logger);
        }

        sfpPackage['isFHTFieldFound'] = Object.keys(fhtFields).length > 0;
        sfpPackage['fhtFields'] = fhtFields;
        return sfpPackage;
    }

    private async addFieldsFromComponentSet(
        fhtFields: { [key: string]: Array<string> },
        componentSet: ComponentSet
    ): Promise<Record<string, Array<string>>> {
        let sourceComponents = componentSet.getSourceComponents().toArray();

        for (const sourceComponent of sourceComponents) {
            if (sourceComponent.type.name !== registry.types.customobject.children.types.customfield.name) {
                continue;
            }

            let customField = sourceComponent.parseXmlSync().CustomField;
            if (customField['trackHistory'] == 'true') {
                let objName = sourceComponent.parent.fullName;
                if (!fhtFields[objName]) fhtFields[objName] = [];
                fhtFields[objName].push(sourceComponent.name);
            }
        }
        return fhtFields;
    }

    public async isEnabled(sfpPackage: SfpPackage,logger:Logger): Promise<boolean> {
        if (sfpPackage.packageType != PackageType.Data) return true;
        else return false;
    }
}

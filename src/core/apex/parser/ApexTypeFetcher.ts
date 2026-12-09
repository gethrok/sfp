import * as fs from 'fs-extra';
const path = require('path');
const { globSync } = require('glob');

import ApexTypeListener from './listeners/ApexTypeListener';

import { ApexErrorListener, ApexParserFactory, ApexParseTreeWalker } from '@apexdevtools/apex-parser';
import SFPLogger, { LoggerLevel } from '@flxbl-io/sfp-logger';
import { ApexClasses } from '../../package/SfpPackage';

class ThrowingApexErrorListener extends ApexErrorListener {
    apexSyntaxError(line: number, column: number, message: string): never {
        // The parser's built-in exception in 5.3.0 drops the diagnostic message.
        throw Object.assign(new Error(message), { line, column });
    }
}

/**
 * Get Apex type of cls files in a search directory.
 * Sorts files into classes, test classes and interfaces.
 */
export default class ApexTypeFetcher {
    private apexSortedByType: ApexSortedByType = {
        class: [],
        testClass: [],
        interface: [],
        parseError: [],
    };

    constructor(private searchDir: string) {}

    public getClassesClassifiedByType(clsFiles?: string[]): ApexSortedByType {
        if (clsFiles === undefined) {
            if (!fs.existsSync(this.searchDir)) {
                throw new Error(`Search directory does not exist`);
            }
            clsFiles = globSync(`**/*.cls`, {
                cwd: this.searchDir,
                absolute: true,
            });
        }

        for (let clsFile of clsFiles) {
            let clsPayload: string = fs.readFileSync(clsFile, 'utf8');
            let fileDescriptor: FileDescriptor = {
                name: path.basename(clsFile, '.cls'),
                filepath: clsFile,
            };

            // Parse cls file
            let compilationUnitContext;
            try {
                const parser = ApexParserFactory.createParser(clsPayload);
                parser.addErrorListener(new ThrowingApexErrorListener());
                compilationUnitContext = parser.compilationUnit();
            } catch (err) {
                SFPLogger.log(`Failed to parse ${clsFile} in ${this.searchDir}`, LoggerLevel.WARN);
                SFPLogger.log(err.message, LoggerLevel.WARN);

                fileDescriptor.error = err;
                this.apexSortedByType.parseError.push(fileDescriptor);

                continue;
            }

            let apexTypeListener: ApexTypeListener = new ApexTypeListener();

            // Walk parse tree to determine Apex type
            ApexParseTreeWalker.DEFAULT.walk(apexTypeListener, compilationUnitContext);

            let apexType = apexTypeListener.getApexType();

            if (apexType.class) {
                this.apexSortedByType.class.push(fileDescriptor);
                if (apexType.testClass) {
                    this.apexSortedByType.testClass.push(fileDescriptor);
                }
            } else if (apexType.interface) {
                this.apexSortedByType.interface.push(fileDescriptor);
            } else {
                fileDescriptor.error = { message: 'Unknown Apex Type' };
                this.apexSortedByType.parseError.push(fileDescriptor);
            }
        }
        return this.apexSortedByType;
    }

    public getTestClasses(): ApexClasses {
        let testClassNames: ApexClasses = this.apexSortedByType.testClass.map((fileDescriptor) => fileDescriptor.name);
        return testClassNames;
    }

    public getClassesOnlyExcludingTestsAndInterfaces(): ApexClasses {
        let packageClasses: ApexClasses = this.apexSortedByType.class.map((fileDescriptor) => fileDescriptor.name);

        if (packageClasses != null) {
            let testClassesInPackage: ApexClasses = this.apexSortedByType.testClass.map(
                (fileDescriptor) => fileDescriptor.name
            );
            if (testClassesInPackage != null && testClassesInPackage.length > 0)
                packageClasses = packageClasses.filter((item) => !testClassesInPackage.includes(item));

            let interfacesInPackage: ApexClasses = this.apexSortedByType.testClass.map(
                (fileDescriptor) => fileDescriptor.name
            );
            if (interfacesInPackage != null && interfacesInPackage.length > 0)
                packageClasses = packageClasses.filter((item) => !interfacesInPackage.includes(item));

            let parseError: ApexClasses = this.apexSortedByType.parseError.map((fileDescriptor) => fileDescriptor.name);
            if (parseError != null && parseError.length > 0)
                packageClasses = packageClasses.filter((item) => !parseError.includes(item));
        }
        return packageClasses;
    }
}

export type ApexSortedByType = {
    class: FileDescriptor[];
    testClass: FileDescriptor[];
    interface: FileDescriptor[];
    parseError: FileDescriptor[];
};

export type FileDescriptor = {
    name: string;
    filepath: string;
    error?: any;
};

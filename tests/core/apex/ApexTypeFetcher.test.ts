import * as fs from 'fs-extra';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ApexTypeFetcher from '../../../src/core/apex/parser/ApexTypeFetcher';

describe('ApexTypeFetcher', () => {
    let directory: string;

    beforeEach(() => {
        directory = fs.mkdtempSync(join(tmpdir(), 'sfp-apex-test-'));
    });

    afterEach(() => {
        fs.removeSync(directory);
    });

    it('discovers a test class with a triple-quoted JSON request body', () => {
        const name = 'TestApiRequestRestEntry';
        const filepath = join(directory, `${name}.cls`);

        fs.writeFileSync(
            filepath,
            `@IsTest
private without sharing class TestApiRequestRestEntry {
    @IsTest
    private static void positiveFilesPartitionPostCall() {
        RestRequest request = new RestRequest();
        request.requestBody = Blob.valueOf('''
[
    {"firstName": "Susi", "text": "Test 1"},
    {"firstName": "Friedrich", "text": "Test 2"}
]''');
    }
}
`
        );

        const fetcher = new ApexTypeFetcher(directory);
        const classes = fetcher.getClassesClassifiedByType();

        expect(classes.parseError).toEqual([]);
        expect(fetcher.getTestClasses()).toEqual([name]);
    });

    it('keeps the parser diagnostic for invalid Apex', () => {
        const filepath = join(directory, 'InvalidApex.cls');
        fs.writeFileSync(
            filepath,
            "@IsTest private class InvalidApex { @IsTest static void example() { System.debug('test') } }"
        );

        const fetcher = new ApexTypeFetcher(directory);
        const classes = fetcher.getClassesClassifiedByType();

        expect(fetcher.getTestClasses()).toEqual([]);
        expect(classes.parseError).toEqual([
            {
                name: 'InvalidApex',
                filepath,
                error: expect.objectContaining({ message: "missing ';' at '}'", line: 1 }),
            },
        ]);
    });
});

import { execFileSync } from 'child_process';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import ImpactPackage from '../../../src/commands/impact/package';
import Git from '../../../src/core/git/Git';

describe('impact package tag baseline', () => {
    const originalDirectory = process.cwd();
    let directory: string;
    const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();

    async function impact(basebranch: string) {
        const command: ImpactPackage = Object.assign(Object.create(ImpactPackage.prototype), {
            flags: { basebranch },
        });
        return command.execute();
    }

    beforeAll(() => {
        jest.spyOn(Git.prototype, 'addSafeConfig').mockResolvedValue(undefined);
        directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sfp-impact-'));
        process.chdir(directory);
        git('init', '-q', '-b', 'main');
        git('config', 'user.email', 'test@example.org');
        git('config', 'user.name', 'Test');
        git('remote', 'add', 'origin', 'https://example.invalid/org/project.git');
        fs.writeJsonSync('sfdx-project.json', {
            packageDirectories: ['billing', 'core'].map(name => ({
                package: name, path: name, versionNumber: '1.0.0.0',
            })),
        });
        fs.writeFileSync('.forceignore', '');
        fs.outputFileSync('billing/file', 'original');
        fs.outputFileSync('core/file', 'original');
        git('add', '.');
        git('commit', '-qm', 'initial');
        git('tag', '-a', 'core_v1.0.0.1', '-m', 'initial');
        git('tag', '-a', 'billing_v1.0.0.1', '-m', 'initial');
        git('switch', '-qc', 'feature');
        fs.writeFileSync('billing/file', 'changed');
        git('commit', '-qam', 'change billing');
        git('tag', '-a', 'billing_v1.0.0.2', '-m', 'feature');
    });

    afterAll(() => {
        jest.restoreAllMocks();
        process.chdir(originalDirectory);
        fs.removeSync(directory);
    });

    it('ignores newer feature tags when the baseline is main or its commit', async () => {
        await expect(impact('main')).resolves.toEqual(['billing']);
        expect(fs.readJsonSync('impacted-package.json')).toEqual(['billing']);
        await expect(impact(git('rev-parse', 'main'))).resolves.toEqual(['billing']);
        await expect(impact('feature')).resolves.toEqual([]);
    });

    it('rejects unknown refs before selecting packages', async () => {
        await expect(impact('missing-ref')).rejects.toThrow("Cannot resolve --basebranch 'missing-ref'");
    });
});

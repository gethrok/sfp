import fs from 'node:fs';
import path from 'node:path';
import FileSystem from '../utils/FileSystem';
import { isAliasMergeMode } from './SfpPackage';

/** Original packages group aliases under main/. Older flat packages keep them at the root. */
export function getAliasRoot(packageDirectory: string): string {
    const main = path.join(packageDirectory, 'main');
    return fs.lstatSync(main, { throwIfNoEntry: false })?.isDirectory() ? main : packageDirectory;
}

/** Installation and drift both need the selected path relative to the package directory. */
export async function resolveAliasDirectory(
    root: string,
    aliasfy: boolean | { mergeMode: boolean },
    alias: string | undefined,
    isSandbox: () => Promise<boolean>
): Promise<string | undefined> {
    const aliasRoot = getAliasRoot(root);
    const merged = isAliasMergeMode(aliasfy);
    const folders = fs.readdirSync(aliasRoot, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => entry.name);

    let selected = folders.find(name => name === alias);
    if (!selected && !merged && alias) {
        // Classic packages also allow aliases nested below a custom directory.
        selected = FileSystem.readdirRecursive(aliasRoot, true).find(file =>
            path.basename(file) === alias && fs.lstatSync(path.join(aliasRoot, file)).isDirectory()
        );
    }
    // A sibling alias's own main/default metadata must never become the fallback.
    if (!selected && (merged || await isSandbox())) selected = folders.find(name => name === 'default');
    return selected && path.relative(root, path.join(aliasRoot, selected));
}

import fs from 'node:fs';
import path from 'node:path';
import FileSystem from '../utils/FileSystem';
import { isAliasMergeMode } from './SfpPackage';

/** Resolve an artifact's environment folder using the same rules for installation and drift checks. */
export async function resolveAliasDirectory(
    root: string,
    aliasfy: boolean | { mergeMode: boolean },
    alias: string | undefined,
    isSandbox: () => Promise<boolean>
): Promise<string | undefined> {
    const merged = isAliasMergeMode(aliasfy);
    const files = merged ? fs.readdirSync(root) : FileSystem.readdirRecursive(root, true);
    const findFolder = (name: string) => files.find(file =>
        path.basename(file) === name && fs.lstatSync(path.join(root, file)).isDirectory()
    );
    const match = alias && findFolder(alias);
    if (match) return match;
    return (merged || await isSandbox()) ? findFolder('default') : undefined;
}

import { lstatSync } from 'node:fs';
import path from 'node:path';
import { isAliasMergeMode, PackageType } from './SfpPackage';

export default function isPackageEligibleForPrepare(
    descriptor: { path: string; type?: string; aliasfy?: boolean | { mergeMode: boolean } },
    projectDirectory: string
): boolean {
    if (!descriptor.aliasfy) return true;
    if (!isAliasMergeMode(descriptor.aliasfy)) return descriptor.type === PackageType.Data;

    const defaultDirectory = path.join(projectDirectory || '', descriptor.path, 'default');
    return lstatSync(defaultDirectory, { throwIfNoEntry: false })?.isDirectory() === true;
}

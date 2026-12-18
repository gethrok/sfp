import { lstatSync } from 'node:fs';
import path from 'node:path';
import { isAliasMergeMode, PackageType } from './SfpPackage';
import { getAliasRoot } from './resolveAliasDirectory';

interface PackageDirectory {
    path: string;
    type?: string;
    aliasfy?: boolean | { mergeMode: boolean };
    package?: string;
    dependencies?: { package: string }[];
}

export default function isPackageEligibleForPrepare(
    descriptor: PackageDirectory,
    projectDirectory: string
): boolean {
    if (!descriptor.aliasfy) return true;
    if (!isAliasMergeMode(descriptor.aliasfy)) return descriptor.type === PackageType.Data;

    const aliasRoot = getAliasRoot(path.join(projectDirectory || '', descriptor.path));
    const defaultDirectory = path.join(aliasRoot, 'default');
    return lstatSync(defaultDirectory, { throwIfNoEntry: false })?.isDirectory() === true;
}

export function getPrepareDependencyProjectConfig<T extends { packageDirectories: PackageDirectory[] }>(
    projectConfig: T,
    projectDirectory: string,
    packageName?: string
): T {
    const packages = projectConfig.packageDirectories;
    const packagesByName = new Map(packages.filter((pkg) => pkg.package).map((pkg) => [pkg.package, pkg]));
    const included = new Set(packages.filter((pkg) =>
        (packageName === undefined || pkg.package === packageName) &&
        (!isAliasMergeMode(pkg.aliasfy) || isPackageEligibleForPrepare(pkg, projectDirectory))
    ));

    // Visiting newly added entries retains indirect dependencies of the packages used in prepare.
    for (const pkg of included) {
        for (const dependency of pkg.dependencies ?? []) {
            const dependencyPackage = packagesByName.get(dependency.package);
            if (dependencyPackage) included.add(dependencyPackage);
        }
    }

    return { ...projectConfig, packageDirectories: packages.filter((pkg) => included.has(pkg)) };
}

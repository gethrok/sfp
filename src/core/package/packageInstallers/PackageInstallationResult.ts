import type SfpPackage from '../SfpPackage';

export type DeploymentApex = Required<Pick<
    SfpPackage, 'isApexFound' | 'apexTestClassses' | 'apexClassWithOutTestClasses' | 'triggers'
>>;

export type PackageInstallationResult = {
    result: PackageInstallationStatus;
    deploy_id?: string;
    message?: string;
    elapsedTime?:number;
    isPreScriptExecutionSuceeded?: boolean;
    isPostScriptExecutionSuceeeded?:boolean;
    numberOfComponentsDeployed?:number;
    deploymentApex?: DeploymentApex;
};

export enum PackageInstallationStatus {
    Skipped,
    Succeeded,
    Failed,
}

export const encryptionProfileSetting='encryption.activeProfileId';

export type KeyMetadata={keyId:string;fingerprint:string};
export type KeyStatus={releaseId:string;profile:(KeyMetadata&{profileId:string;available:boolean})|null;
  loadedKeys:(KeyMetadata&{eligible:boolean})[];rotation:{rotationId:string;fromKeyId:string;status:string;rewrapped:string;
    sourceKeyAvailable:boolean;startedAt:string;completedAt:string|null;lastErrorCode:string|null}|null};
export type StartKeyRotation={commandId:string;expectedReleaseId:string;keyId:string;fingerprint:string;confirmedFleet:true};

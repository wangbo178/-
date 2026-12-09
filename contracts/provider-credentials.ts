export const credentialKeys=['bailian.apiKey','dashvector.apiKey'] as const;
export type CredentialKey=typeof credentialKeys[number];
export const providerCredentialValue=/^[A-Za-z0-9._-]{8,512}(?![\s\S])/;
export type CredentialEntry={id:string;version:number;active:boolean;candidateId:string|null;
  state:'ACTIVE'|'UNAVAILABLE'|'DRAFT'|'VERIFIED'|'STALE'|'HISTORICAL'|'REVOKED';verifiedForRelease:string|null;createdAt:string};
export type CredentialStatus={releaseId:string;providers:{key:CredentialKey;versions:CredentialEntry[]}[]};

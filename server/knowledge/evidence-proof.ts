import {constants,sign,verify} from 'node:crypto';
import type {Pool,RowDataPacket} from 'mysql2/promise';
import {DomainError} from '../../contracts/errors.js';
import {isUint64,isUuid} from '../../contracts/meeting-events.js';
import type {PrivateKeyRing} from '../config/crypto.js';
import type {ConfigRepository} from '../data/config-repository.js';

export type EvidenceBinding={userId:string;tenantId:string;epoch:string;chunkId:string;documentId:string;kbId:string;
  version:number;hash:string;generation:string;profileId:string;libraryRevision?:string;expires:number};
export type EvidenceSigner={seal(data:Omit<EvidenceBinding,'expires'>):string;open(token:string):EvidenceBinding};
export type EvidenceProof=()=>Promise<EvidenceSigner>;
export const staleEvidence=()=>new DomainError('EVIDENCE_STALE','资料引用已失效，请重新检索',409);
const base=(v:string)=>Buffer.from('raccoon:knowledge-evidence:v1:'+v,'utf8');
export function evidenceIdentity(pool:Pool,repo:ConfigRepository,ring:PrivateKeyRing):EvidenceProof{
  return async()=>{
    const profile=(await repo.systemSnapshot()).values['encryption.activeProfileId'];
    if(typeof profile!=='string')throw staleEvidence();
    const [rows]=await pool.execute<RowDataPacket[]>(`SELECT active_key_id,public_key_fingerprint FROM encryption_profiles
      WHERE profile_id=? AND state='ACTIVE'`,[profile]);
    const id=rows[0]?.active_key_id;
    if(typeof id!=='string'||!ring.matchesFingerprint(id,rows[0]?.public_key_fingerprint))throw staleEvidence();
    const options={padding:constants.RSA_PKCS1_PSS_PADDING,saltLength:constants.RSA_PSS_SALTLEN_DIGEST};
    return {
      seal(data){
        const encoded=Buffer.from(JSON.stringify({...data,expires:Date.now()+600_000})).toString('base64url');
        return encoded+'.'+sign('sha256',base(encoded),{key:ring.privateKey(id),...options}).toString('base64url');
      },
      open(token){
        if(typeof token!=='string'||token.length>2300||!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token))throw staleEvidence();
        const [encoded,signed]=token.split('.') as [string,string];
        if(!verify('sha256',base(encoded),{key:ring.publicKey(id),...options},Buffer.from(signed,'base64url')))throw staleEvidence();
        let data:EvidenceBinding;
        try{data=JSON.parse(Buffer.from(encoded,'base64url').toString('utf8'));}catch{throw staleEvidence();}
        if(!data||![data.userId,data.chunkId,data.documentId,data.kbId,data.generation].every(isUuid)||
          typeof data.tenantId!=='string'||!isUint64(data.epoch)||data.libraryRevision!==undefined&&!isUint64(data.libraryRevision)||
          !Number.isSafeInteger(data.version)||data.version<1||
          ![data.hash,data.profileId].every(x=>typeof x==='string'&&/^[0-9a-f]{64}$/.test(x))||
          !Number.isSafeInteger(data.expires)||data.expires<=Date.now())throw staleEvidence();
        return data;
      }
    };
  };
}

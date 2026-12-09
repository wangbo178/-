import {constants,createCipheriv,createDecipheriv,createHash,createPrivateKey,createPublicKey,
  privateDecrypt,publicEncrypt,randomBytes,timingSafeEqual,type KeyObject} from 'node:crypto';
import {DomainError} from '../../contracts/errors.js';

export interface SecretContext {databaseScope:string;scopeType:string;scopeId:string;configKey:string;secretId:string;secretVersion:number}
export interface EncryptedSecret {
  cryptoVersion:1;keyId:string;wrapAlg:'RSA-OAEP-256';contentAlg:'A256GCM';
  encryptedDek:Buffer;nonce:Buffer;ciphertext:Buffer;authTag:Buffer;
}
export class PrivateKeyRing {
  private readonly keys=new Map<string,KeyObject>();
  private readonly fingerprints=new Map<string,string>();
  constructor(pems:Record<string,string>){
    for(const [id,pem] of Object.entries(pems)){
      if(!/^[A-Za-z0-9_-]{1,64}$/.test(id))throw new DomainError('INVALID_KEY_ID','密钥标识无效');
      const key=createPrivateKey(pem);
      if(key.asymmetricKeyType!=='rsa'||(key.asymmetricKeyDetails?.modulusLength??0)<2048)
        throw new DomainError('INVALID_RSA_KEY','要求至少2048位RSA密钥');
      this.keys.set(id,key);
      this.fingerprints.set(id,createHash('sha256').update(createPublicKey(key).export({format:'der',type:'spki'})).digest('hex'));
    }
    if(!this.keys.size)throw new DomainError('KEY_NOT_AVAILABLE','私钥密钥环为空');
  }
  privateKey(id:string){const key=this.keys.get(id);if(!key)throw new DomainError('KEY_NOT_AVAILABLE','私钥不可用');return key;}
  publicKey(id:string){return createPublicKey(this.privateKey(id));}
  fingerprint(id:string){const value=this.fingerprints.get(id);if(!value)throw new DomainError('KEY_NOT_AVAILABLE','私钥不可用');return value;}
  matchesFingerprint(id:string,fingerprint:unknown){return typeof fingerprint==='string'&&this.fingerprints.get(id)===fingerprint;}
  publicMetadata(){return [...this.fingerprints].map(([keyId,fingerprint])=>({keyId,fingerprint}));}
}
function aad(c:SecretContext):Buffer {
  return Buffer.from(JSON.stringify([c.databaseScope,c.scopeType,c.scopeId,c.configKey,c.secretId,c.secretVersion,1]),'utf8');
}
const rsaOptions={padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'};
export function encryptSecret(plaintext:Buffer,context:SecretContext,keyId:string,ring:PrivateKeyRing):EncryptedSecret {
  const dek=randomBytes(32);const nonce=randomBytes(12);
  try{
    const cipher=createCipheriv('aes-256-gcm',dek,nonce,{authTagLength:16});cipher.setAAD(aad(context));
    const ciphertext=Buffer.concat([cipher.update(plaintext),cipher.final()]);
    return {cryptoVersion:1,keyId,wrapAlg:'RSA-OAEP-256',contentAlg:'A256GCM',
      encryptedDek:publicEncrypt({...rsaOptions,key:ring.publicKey(keyId)},dek),nonce,ciphertext,authTag:cipher.getAuthTag()};
  }finally{dek.fill(0);}
}
export function decryptSecret(secret:EncryptedSecret,context:SecretContext,ring:PrivateKeyRing):Buffer {
  let dek:Buffer|undefined;let unverified:Buffer|undefined;let final:Buffer|undefined;
  try{
    if(secret.cryptoVersion!==1||secret.wrapAlg!=='RSA-OAEP-256'||secret.contentAlg!=='A256GCM'||secret.nonce.length!==12||secret.authTag.length!==16)
      throw new Error('invalid envelope');
    dek=privateDecrypt({...rsaOptions,key:ring.privateKey(secret.keyId)},secret.encryptedDek);
    if(dek.length!==32)throw new Error('invalid key');
    const decipher=createDecipheriv('aes-256-gcm',dek,secret.nonce,{authTagLength:16});
    decipher.setAAD(aad(context));decipher.setAuthTag(secret.authTag);
    unverified=decipher.update(secret.ciphertext);
    final=decipher.final(); // 认证通过后才返回任何明文
    return Buffer.concat([unverified,final]);
  }catch{throw new DomainError('SECRET_DECRYPT_FAILED','敏感配置解密失败');}
  finally{dek?.fill(0);unverified?.fill(0);final?.fill(0);}
}
export function rewrapSecret(secret:EncryptedSecret,newKeyId:string,ring:PrivateKeyRing):EncryptedSecret {
  if(secret.cryptoVersion!==1||secret.wrapAlg!=='RSA-OAEP-256'||secret.contentAlg!=='A256GCM')
    throw new DomainError('SECRET_DECRYPT_FAILED','敏感配置重封失败');
  return {...secret,keyId:newKeyId,encryptedDek:rewrapDek(secret.encryptedDek,secret.keyId,newKeyId,ring)};
}
export function rewrapDek(encryptedDek:Buffer,from:string,to:string,ring:PrivateKeyRing):Buffer {
  let dek:Buffer|undefined;let verified:Buffer|undefined;
  try{
    dek=privateDecrypt({...rsaOptions,key:ring.privateKey(from)},encryptedDek);
    if(dek.length!==32)throw new Error('invalid key');
    const wrapped=publicEncrypt({...rsaOptions,key:ring.publicKey(to)},dek);
    verified=privateDecrypt({...rsaOptions,key:ring.privateKey(to)},wrapped);
    if(verified.length!==32||!timingSafeEqual(dek,verified))throw new Error('invalid rewrap');
    return wrapped;
  }catch{throw new DomainError('SECRET_DECRYPT_FAILED','敏感配置重封失败');}
  finally{dek?.fill(0);verified?.fill(0);}
}

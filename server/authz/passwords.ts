import {randomBytes,scrypt as deriveScrypt,timingSafeEqual} from 'node:crypto';
import {promisify} from 'node:util';
import {argon2id,hash,verify} from 'argon2';
import {DomainError} from '../../contracts/errors.js';

const scrypt=promisify(deriveScrypt);
// Application baseline in KiB, independent of provider or user settings.
export const passwordBaseline=Object.freeze({type:argon2id,version:0x13,memoryCost:19456,timeCost:2,parallelism:1,hashLength:32});
const currentHash=/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}(?![\s\S])/;
const legacyHash=/^scrypt\$([0-9a-f]{32})\$([0-9a-f]{128})(?![\s\S])/;
// Public vector. Unknown and disabled accounts do the same Argon2id work as current accounts.
const dummyHash='$argon2id$v=19$m=19456,t=2,p=1$AAAAAAAAAAAAAAAAAAAAAA$iVPy6DSJXbaiNGYzcgQSNBgmMwBo9IksfTVUxyMOO1k';
const dummyLegacySalt=Buffer.alloc(16);

export async function passwordHash(password:string){
  if(password.length<12||password.length>1024)throw new DomainError('PASSWORD_POLICY','密码长度须为12至1024个字符');
  return rehashPassword(password);
}

/** Only called for a new password or after successfully checking an existing credential. */
export async function rehashPassword(password:string){
  return hash(password,{...passwordBaseline,salt:randomBytes(16)});
}

export async function checkPassword(password:string,encoded:string|undefined):Promise<'valid'|'upgrade'|'invalid'>{
  // While both formats are accepted, use the same KDFs for failed legacy, current and unknown-account attempts.
  const legacy=encoded?legacyHash.exec(encoded):null;
  const actual=await scrypt(password,legacy?Buffer.from(legacy[1]!,'hex'):dummyLegacySalt,64) as Buffer;
  let oldMatches=false;
  try{
    if(legacy){const expected=Buffer.from(legacy[2]!,'hex');try{oldMatches=timingSafeEqual(actual,expected);}finally{expected.fill(0);}}
  }finally{actual.fill(0);}
  if(oldMatches)return 'upgrade'; // The caller will derive the new Argon2id hash before issuing a session.
  if(encoded&&currentHash.test(encoded))return await verify(encoded,password)?'valid':'invalid';
  else{
    await verify(dummyHash,password);
    return 'invalid';
  }
}

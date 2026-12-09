import {maxSkillArchiveBytes} from '../../contracts/skill-packages.js';
import {DomainError} from '../../contracts/errors.js';
import {inspectSkillArchive} from './archive.js';

let body=Buffer.alloc(maxSkillArchiveBytes),offset=0,header=Buffer.alloc(0),started=false,request:unknown;
try{
  for await(const value of process.stdin){
    let part=Buffer.isBuffer(value)?value:Buffer.from(value);
    if(!started){
      const end=part.indexOf(10);if(header.length+(end<0?part.length:end)>4096)throw new Error();
      header=Buffer.concat([header,end<0?part:part.subarray(0,end)]);
      if(end<0)continue;
      request=JSON.parse(header.toString('utf8'));started=true;part=part.subarray(end+1);
    }
    if(offset+part.length>body.length)throw new Error();
    part.copy(body,offset);offset+=part.length;
  }
  if(!started||!request||typeof request!=='object')throw new Error();
  const refs=(request as {refs?:unknown}).refs;
  if(refs!==undefined&&(!Array.isArray(refs)||refs.some(r=>typeof r!=='string')))throw new Error();
  const verified=await inspectSkillArchive(body.subarray(0,offset),AbortSignal.timeout(8500),refs);
  process.stdout.write(JSON.stringify(verified)+'\n');
}catch(error){
  const failure=error instanceof DomainError?error.code:'SKILL_ARCHIVE_INVALID';
  process.stdout.write(JSON.stringify({failure})+'\n');
}
finally{body.fill(0);header.fill(0);}

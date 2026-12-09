import {spawn} from 'node:child_process';
import {existsSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {addAbortSignal} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {DomainError} from '../../contracts/errors.js';
import {inspectSkillArchive} from './archive.js';

export type SkillArchiveInspector=typeof inspectSkillArchive;
const here=dirname(fileURLToPath(import.meta.url));
const root=existsSync(join(here,'..','..','package.json'))?join(here,'..','..'):join(here,'..','..','..');
const childPath=join(root,'dist','server','skills','archive-child.js');
const limits={SKILL_ARCHIVE_INVALID:['Skill 压缩包或清单不符合要求',422],SKILL_RESOURCE_NOT_ALLOWED:['所选资料不在此版本的允许清单中',403],
  SKILL_CONTEXT_LIMIT:['所选资料超过一次加载上限',413]} as const;
const failed=()=>new DomainError('SKILL_WORKER_UNAVAILABLE','Skill 校验服务暂不可用',503);

export const inspectSkillInWorker:SkillArchiveInspector=async(bytes,parent,refs)=>{
  if(!existsSync(childPath))throw failed();
  const signal=AbortSignal.any([parent,AbortSignal.timeout(12_000)]);signal.throwIfAborted();
  const env:NodeJS.ProcessEnv={};for(const name of ['SystemRoot','WINDIR'])if(process.env[name])env[name]=process.env[name];
  const readable=['package.json','dist/contracts','dist/server/skills','node_modules/yauzl','node_modules/pend'];
  const child=spawn(process.execPath,['--permission','--disallow-code-generation-from-strings','--max-old-space-size=64',
    '--max-semi-space-size=4',...readable.map(path=>'--allow-fs-read='+join(root,path)),childPath],
    {cwd:root,env,windowsHide:true,stdio:['pipe','pipe','ignore']});
  const closed=new Promise<number|null>((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
  const feed=pipeline((async function*(){yield Buffer.from(JSON.stringify({refs})+'\n');yield bytes;})(),child.stdin,{signal});
  void closed.catch(()=>{});void feed.catch(()=>{});
  const stop=()=>child.kill();signal.addEventListener('abort',stop,{once:true});
  try{
    let size=0;const chunks:Buffer[]=[];
    for await(const part of addAbortSignal(signal,child.stdout)){
      if((size+=part.length)>512*1024)throw failed();chunks.push(part);
    }
    await feed;
    if(await closed!==0)throw failed();
    const raw=Buffer.concat(chunks),out=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
    raw.fill(0);chunks.forEach(c=>c.fill(0));
    if(typeof out?.failure==='string'&&Object.hasOwn(limits,out.failure)){
      const [message,status]=limits[out.failure as keyof typeof limits];throw new DomainError(out.failure,message,status);
    }
    if(out?.index?.archiveSha256!==createHash('sha256').update(bytes).digest('hex')||
      (refs!==undefined)!==Boolean(out.selection))throw failed();
    return out;
  }catch(error){if(parent.aborted)throw parent.reason;throw error instanceof DomainError?error:failed();}
  finally{signal.removeEventListener('abort',stop);if(child.exitCode===null)child.kill();await Promise.allSettled([closed,feed]);}
};

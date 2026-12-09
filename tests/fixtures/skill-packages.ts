import {createHash} from 'node:crypto';
import {zip} from './documents.js';

const bytes=(text:string)=>Buffer.from(text);
export const hashSkillFixture=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
export const fixtureDependency={name:'approved-package',version:'2.0.0',sha256:'a'.repeat(64)};
export function skillEntries(version='1.0.0',options:{id?:string;python?:boolean;instruction?:string;lock?:object[];manifest?:object}={}):[string,Buffer][]{
  const {id='minute-format',python=false,instruction=`整理格式示例 ${version}`,lock=[fixtureDependency],manifest={}}=options;
  const dependencies=bytes(JSON.stringify(lock));
  return [
    ['manifest.json',bytes(JSON.stringify({id,version,title:'会议格式参考',description:'负责输出格式',platform:python?'windows':'any',
      triggers:['整理格式'],permissions:['read-references',...(python?['execute-python']:[])],references:['references/example.md','references/not-selected.txt'],assets:[],
      ...(python?{entry:'scripts/main.py',dependencyLockSha256:hashSkillFixture(dependencies)}:{}),...manifest}))],
    ['SKILL.md',bytes(instruction)],['references/example.md',bytes(`已选参考 ${version}`)],['references/not-selected.txt',bytes(`不可传给模型的标记 ${version}`)],
    ...(python?[['dependencies.lock',dependencies],['scripts/main.py',bytes('print("fixture")')]] as [string,Buffer][]:[])
  ];
}
export const skillZip=(...args:Parameters<typeof skillEntries>)=>zip(skillEntries(...args));

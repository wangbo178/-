import {test} from 'node:test';
import assert from 'node:assert/strict';
import {zip} from './fixtures/documents.js';
import {fixtureDependency,skillEntries,skillZip} from './fixtures/skill-packages.js';
import {inspectSkillArchive} from '../server/skills/archive.js';

const signal=()=>AbortSignal.timeout(3000);
test('Skill ZIP canonicalizes package identity, resolves only explicit references and pins dependency hashes',async()=>{
  const one=await inspectSkillArchive(skillZip('1.0.0',{python:true}),signal(),['references/example.md']);
  const reordered=await inspectSkillArchive(zip(skillEntries('1.0.0',{python:true}).reverse()),signal(),[]);
  assert.equal(one.index.packageSha256,reordered.index.packageSha256);assert.notEqual(one.index.archiveSha256,reordered.index.archiveSha256);
  assert.deepEqual(one.index.dependencies,[fixtureDependency]);
  assert.deepEqual(one.selection,{instruction:'整理格式示例 1.0.0',references:[{path:'references/example.md',text:'已选参考 1.0.0'}]});
  await assert.rejects(inspectSkillArchive(skillZip(),signal(),['SKILL.md']),{code:'SKILL_RESOURCE_NOT_ALLOWED'});
  await assert.rejects(inspectSkillArchive(skillZip('1.0.0',{python:true}),signal(),['scripts/main.py']),{code:'SKILL_RESOURCE_NOT_ALLOWED'});
  await assert.rejects(inspectSkillArchive(skillZip('1.0.0',{python:true,manifest:{dependencyLockSha256:'0'.repeat(64)}}),signal()),{code:'SKILL_ARCHIVE_INVALID'});
});
test('Skill ZIP rejects traversal, links, collisions, CRC errors and hidden content',async()=>{
  for(const name of ['../instead','/root','references/CON.txt','references/x:fork.txt','references\\file.txt','References/Example.md','manifest.json','assets/a.svg']){
    await assert.rejects(inspectSkillArchive(zip([...skillEntries(),[name,Buffer.from('test')]]),signal()),{code:'SKILL_ARCHIVE_INVALID'});
  }
  const linked=skillZip();const central=linked.indexOf(Buffer.from('504b0102','hex'));linked.writeUInt32LE(0xa1ff0000,central+38);
  await assert.rejects(inspectSkillArchive(linked,signal()),{code:'SKILL_ARCHIVE_INVALID'});
  const badCrc=skillZip();badCrc.writeUInt32LE(0,central+16);
  await assert.rejects(inspectSkillArchive(badCrc,signal()),{code:'SKILL_ARCHIVE_INVALID'});
  const over=skillEntries();over[1]![1]=Buffer.alloc(24000,65);
  await assert.rejects(inspectSkillArchive(zip(over),signal()),{code:'SKILL_ARCHIVE_INVALID'});
});

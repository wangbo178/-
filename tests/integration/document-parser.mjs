import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {Readable} from 'node:stream';
import {parseInWorker} from '../../server/knowledge/parser-process.ts';
import {zip,pdf} from '../fixtures/documents.ts';
import {fromPreTrained} from '@lenml/tokenizer-qwen2_5';

const ctrl=new AbortController();
const versionId=randomUUID(),digest=b=>createHash('sha256').update(b).digest('hex');
const run=(b,mime,sha256=digest(b))=>parseInWorker(Readable.from([b]),{size:b.length,mime,sha256,versionId},ctrl.signal);
const tokenizer=fromPreTrained();
const count=t=>tokenizer.encode(t,{add_special_tokens:false}).length;
const docx='application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const markdown=Buffer.from('# 项目\r\n\r\n## 阶段\r\n不得删除 12.5 kg\r\n\r\n~~~\r\n# 代码不是标题\r\n~~~\r\n\r\n| 日期 | 行动 |\r\n| :--- | --- |\r\n'+
  Array.from({length:80},(_,i)=>`| 第${i+1}天 | 跟踪事项并核对风险和成本 |`).join('\r\n'));
const md=await run(markdown,'text/markdown');
assert.deepEqual(md,await run(markdown,'text/markdown'),'stable IDs and boundaries');
assert.equal(md.chunks[0].titlePath[0],'项目');
assert.ok(md.chunks.some(x=>x.text.includes('不得删除 12.5 kg')&&x.titlePath.join('/')==='项目/阶段'&&x.locators.some(l=>l.start<=4&&l.end>=4)));
assert.ok(md.chunks.some(x=>x.text.includes('代码不是标题')&&x.titlePath.join('/')==='项目/阶段'));
const tables=md.chunks.filter(x=>x.locators[0].kind==='table');
assert.ok(tables.length>=2);
assert.ok(tables.every(x=>x.text.startsWith('日期 | 行动\n')&&x.locators[0].lineStart>11));
for(const x of md.chunks){
  assert.equal(x.tokenCount,count(x.text));assert.ok(x.tokenCount<=800);
  assert.match(x.chunkId,/^[0-9a-f-]{14}5/);
}
const long=await run(Buffer.from('文本没有被删减！ 🌍'.repeat(3000)),'text/plain');
assert.ok(long.chunks.length>10&&long.chunks.every(x=>x.tokenCount<=800&&!x.text.includes('�')));
assert.ok(long.chunks[1].text.split('\n')[0].length>0);
const nfc=await run(Buffer.from('café\n'),'text/plain');
assert.equal(nfc.normalizedHash,(await run(Buffer.from('cafe\u0301\r\n'),'text/plain')).normalizedHash);
await assert.rejects(run(Buffer.from([0xc3,0x28]),'text/plain'),{code:'DOCUMENT_ENCODING_UTF8_REQUIRED'});
await assert.rejects(run(Buffer.from('changed'),'text/plain','0'.repeat(64)),{code:'DOCUMENT_FILE_CHANGED'});
const p=await run(pdf(['BT /F1 12 Tf 100 100 Td (First page: do not omit 15 kg) Tj ET',
  'BT /F1 12 Tf 100 100 Td (Second page) Tj ET']),'application/pdf');
assert.ok(p.chunks.some(x=>x.locators[0].page===2&&x.text.includes('Second page')));
assert.ok(p.chunks.some(x=>x.locators[0].page===1&&x.text.includes('15 kg')));
await assert.rejects(run(pdf(['q 0 0 100 100 re f Q']),'application/pdf'),{code:'NEEDS_OCR'});

const makeWord=xml=>zip([['[Content_Types].xml',Buffer.from('<Types/>')],['word/document.xml',Buffer.from(xml)],
  ['word/_rels/document.xml.rels',Buffer.from('<Relationships/>')]]);
const ns='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const cell=text=>`<w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`;
const word=await run(makeWord(`<w:document xmlns:w="${ns}"><w:body>
  <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>说明</w:t></w:r></w:p>
  <w:p><w:r><w:t>不少于 10 件。</w:t></w:r><w:del><w:r><w:t>删除内容</w:t></w:r></w:del></w:p>
  <w:tbl><w:tr><w:trPr><w:tblHeader/></w:trPr>${cell('项目')}${cell('数量')}</w:tr>
  <w:tr>${cell('设备')}${cell('20')}</w:tr></w:tbl></w:body></w:document>`),docx);
assert.ok(word.chunks.some(x=>x.text.includes('不少于 10 件')&&!x.text.includes('删除内容')&&x.titlePath[0]==='说明'));
assert.ok(word.chunks.some(x=>x.text.startsWith('项目 | 数量')&&x.text.includes('数量：20')&&x.locators[0].kind==='table'));
await assert.rejects(run(makeWord(`<!DOCTYPE w:document [<!ENTITY sample "unused">]><w:document xmlns:w="${ns}"/>`),docx),
  {code:'DOCUMENT_XML_DOCTYPE'});
console.log('Isolated parser: UTF-8, Markdown headings and tables, PDF pages/NEEDS_OCR, DOCX tables/DTD, Qwen token limits and stable IDs passed.');

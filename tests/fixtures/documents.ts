import {crc32,deflateRawSync} from 'node:zlib';

export function zip(entries:[string,Buffer][]):Buffer{
  const locals:Buffer[]=[],index:Buffer[]=[];
  let offset=0,totalIndex=0;
  for(const [path,data] of entries){
    const name=Buffer.from(path),compressed=deflateRawSync(data),local=Buffer.alloc(30),central=Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt16LE(8,8);
    local.writeUInt32LE(crc32(data),14);local.writeUInt32LE(compressed.length,18);local.writeUInt32LE(data.length,22);
    local.writeUInt16LE(name.length,26);
    central.writeUInt32LE(0x02014b50);central.writeUInt16LE(20,4);central.writeUInt16LE(20,6);central.writeUInt16LE(8,10);
    local.copy(central,16,14,28);central.writeUInt32LE(offset,42);
    locals.push(local,name,compressed);index.push(central,name);
    offset+=local.length+name.length+compressed.length;totalIndex+=central.length+name.length;
  }
  const end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(entries.length,8);end.writeUInt16LE(entries.length,10);
  end.writeUInt32LE(totalIndex,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...locals,...index,end]);
}

export function pdf(pages:string[]):Buffer{
  const objs=[
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_,i)=>(4+i*2)+' 0 R').join(' ')}] >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  ];
  pages.forEach((contents,i)=>{
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 400] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5+2*i} 0 R >>`);
    objs.push(`<< /Length ${Buffer.byteLength(contents)} >>\nstream\n${contents}\nendstream`);
  });
  let body='%PDF-1.4\n';
  const offsets=objs.map((o,i)=>{
    const offset=Buffer.byteLength(body);
    body+=`${i+1} 0 obj\n${o}\nendobj\n`;
    return offset;
  });
  const start=Buffer.byteLength(body);
  body+=`xref\n0 ${objs.length+1}\n0000000000 65535 f \n`;
  for(const offset of offsets)body+=String(offset).padStart(10,'0')+' 00000 n \n';
  return Buffer.from(body+`trailer\n<< /Size ${objs.length+1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`);
}

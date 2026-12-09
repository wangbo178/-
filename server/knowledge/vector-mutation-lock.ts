import type {Pool,RowDataPacket} from 'mysql2/promise';
import {IndexProviderError} from './index-provider.js';

/** Serializes a document's vendor writes with deletion. No row lock spans vendor I/O. */
export async function vectorMutation<T>(pool:Pool,id:string,run:()=>Promise<T>){
  const c=await pool.getConnection(),key='raccoon:vector:'+id;
  try{
    const [r]=await c.execute<RowDataPacket[]>('SELECT GET_LOCK(?,0) AS held',[key]);
    if(r[0]?.held!==1)throw new IndexProviderError('INDEX_VECTOR_LOCK_BUSY',true,5);
    try{return await run();}
    finally{try{await c.execute('SELECT RELEASE_LOCK(?)',[key]);}catch{c.destroy();}}
  }finally{c.release();}
}

import type {PoolConnection} from 'mysql2/promise';

// Readers access the singleton as a level-triggered notification; there is no per-worker acknowledgement to lose.
export const credentialCacheEpochSql="CAST(COALESCE((SELECT epoch FROM credential_cache_epoch WHERE epoch_id=1),0) AS CHAR)";
export async function bumpCredentialCacheEpoch(db:PoolConnection,enabled:boolean){
  if(enabled)await db.execute(`INSERT INTO credential_cache_epoch(epoch_id,epoch) VALUES(1,1) ON DUPLICATE KEY UPDATE epoch=epoch+1`);
}

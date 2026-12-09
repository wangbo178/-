import type {PoolConnection,RowDataPacket} from 'mysql2/promise';

export async function lockBudgetTenant(db:PoolConnection,tenantId:string){
  await db.execute(`INSERT INTO budget_tenant_controls(tenant_id) VALUES(?) ON DUPLICATE KEY UPDATE tenant_id=tenant_id`,[tenantId]);
}

export async function budgetTotals(db:PoolConnection,tenantId:string,start:string|null,includeDisputes=false,includeCorrections=false){
  const [rows]=await db.execute<RowDataPacket[]>(`SELECT
    CAST(COALESCE((SELECT SUM(amount_micros) FROM usage_ledger WHERE tenant_id=? AND created_at>=?
      AND created_at<CURRENT_DATE()+INTERVAL 1 DAY),0)
      ${includeCorrections?`+COALESCE((SELECT SUM(CAST(corrected_micros AS DECIMAL(21,0))-CAST(previous_micros AS DECIMAL(21,0)))
        FROM budget_corrections WHERE tenant_id=? AND budget_date>=? AND budget_date<=CURRENT_DATE()),0)`:''} AS CHAR) AS spent,
    CAST(COALESCE((SELECT SUM(amount_micros) FROM budget_reservations WHERE tenant_id=? AND
      status='RESERVED' AND expires_at>CURRENT_TIMESTAMP(3)),0) AS CHAR) AS reserved,
    CAST(COALESCE((SELECT SUM(amount_micros) FROM budget_reservations WHERE tenant_id=? AND status='REVIEW'),0)
      ${includeDisputes?"+ COALESCE((SELECT SUM(disputed_micros) FROM budget_review_evidence WHERE tenant_id=? AND status IN ('CONFLICT','DISPUTED')),0)":''}
      AS CHAR) AS review`,[tenantId,start,...(includeCorrections?[tenantId,start]:[]),tenantId,tenantId,...(includeDisputes?[tenantId]:[])]);
  const row=rows[0]!;
  return {spent:BigInt(row.spent),reserved:BigInt(row.reserved),review:BigInt(row.review)};
}

/** Shared predicate for live permission reads, including reads by background workers. */
export function grantDeadline(alias:string,timed:boolean,permanent=false){
  if(!timed)return '';
  return ` AND NOT EXISTS(SELECT 1 FROM admin_role_projections expired_projection
    JOIN admin_role_deadlines expiry ON expiry.role_id=expired_projection.role_id
      AND expiry.user_id=expired_projection.user_id
    WHERE expired_projection.grant_id=${alias}.grant_id${permanent?'':' AND expiry.expires_at<=UTC_TIMESTAMP(3)'})`;
}

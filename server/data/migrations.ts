import type {Migration,MigrationStep} from './migration-runner.js';
import {MysqlMigrationConnection} from './mysql-migration-connection.js';

const ngramName='ft_knowledge_chunks_ngram';
const rewrapIndex='ix_secrets_rewrap';
const reservationExpiryIndex='ix_budget_expiry';
const usageReservationIndex='ix_usage_reservation';
async function extraIndexState(connection:MysqlMigrationConnection,tableName:string,indexName:string,columns:readonly string[],
  actual?:Awaited<ReturnType<MysqlMigrationConnection['tableStructure']>>){
  const table=actual??await connection.tableStructure(tableName);
  const rows=table?.indexes.filter(i=>i.name===indexName)??[];
  if(!rows.length)return 'ABSENT';
  return rows.length===columns.length&&rows.every((row,i)=>row.columnName===columns[i]&&
    row.indexType==='BTREE'&&row.visible==='YES'&&row.prefixLength===null&&row.direction==='A'&&Number(row.nonUnique)===1)?'APPLIED':'CONFLICT';
}
const rewrapColumns=['encryption_profile_id','secret_id','secret_version'];
const expirationColumns=['status','expires_at','reservation_id'];
const usageReservationColumns=['tenant_id','reservation_id'];
async function ngramState(connection:MysqlMigrationConnection,actual?:Awaited<ReturnType<MysqlMigrationConnection['tableStructure']>>){
  const table=actual??await connection.tableStructure('knowledge_chunks');
  const matches=table?.indexes.filter(i=>i.name===ngramName)??[];
  if(!matches.length)return 'ABSENT';
  const i=matches[0]!;
  if(matches.length!==1||i.columnName!=='text_body'||i.indexType!=='FULLTEXT'||i.visible!=='YES'||
    i.prefixLength!==null||Number(i.nonUnique)!==1)return 'CONFLICT';
  const [rows]=await connection.query('SHOW CREATE TABLE knowledge_chunks');
  const ddl=(rows as Array<Record<string,string>>)[0]?.['Create Table']??'';
  return /FULLTEXT KEY `ft_knowledge_chunks_ngram`\s*\(`text_body`\)\s*(?:\/\*!\d+\s*)?WITH PARSER\s+`?ngram`?(?:\s|,|$)/i
    .test(ddl)?'APPLIED':'CONFLICT';
}
function createTable(id:string,table:string,sql:string,expected:readonly {name:string;type:string;nullable:boolean}[]):MigrationStep{
  // Parse only the static CREATE TABLE forms in this manifest. Reject an unfamiliar
  // definition so a recovery never adopts a table based on column names alone.
  const body=/^CREATE TABLE \w+ \(([\s\S]*)\) CHARACTER SET utf8mb4$/.exec(sql)?.[1];
  const definitions=body?.match(/(?:[^,()]|\([^()]*\))+/g)?.map(part=>part.trim()).filter(Boolean)??[];
  const indexes:{name:string;unique:boolean;columns:string[]}[]=[];
  const columnRules=new Map<string,{defaultValue:string|null;update:string}>();
  for(const definition of definitions){
    const index=/^(PRIMARY KEY|(?:UNIQUE )?KEY \w+)\(([\w, ]+)\)$/.exec(definition);
    if(index){
      const head=index[1]!;
      indexes.push({name:head==='PRIMARY KEY'?'PRIMARY':head.split(' ').at(-1)!,
        unique:!head.startsWith('KEY '),columns:index[2]!.split(',').map(name=>name.trim())});
      continue;
    }
    const column=/^(\w+) \w+(?:\(\d+\))?(?: UNSIGNED)? (?:NOT NULL|NULL)(?: DEFAULT ('[^']*'|TRUE|FALSE|\d+|CURRENT_TIMESTAMP\(\d+\)))?(?: ON UPDATE (CURRENT_TIMESTAMP\(\d+\)))?(?: (PRIMARY KEY|UNIQUE))?$/.exec(definition);
    if(!column)throw new Error('Unsupported migration table definition: '+table);
    const [,name,raw,update,key]=column;
    const defaultValue=raw===undefined?null:raw==='TRUE'?'1':raw==='FALSE'?'0':raw.startsWith("'")?raw.slice(1,-1):raw;
    columnRules.set(name!,{defaultValue,update:update?'on update '+update.toLowerCase():''});
    if(key)indexes.push({name:key==='PRIMARY KEY'?'PRIMARY':name!,unique:true,columns:[name!]});
  }
  if(columnRules.size!==expected.length||expected.some(c=>!columnRules.has(c.name)))throw new Error('Incomplete migration table definition: '+table);
  return {id,sql,verification:JSON.stringify(expected),reconcilable:true,async inspect(connection){
    if(!(connection instanceof MysqlMigrationConnection))throw new Error('MySQL connection required');
    const actual=await connection.tableStructure(table);
    if(!actual)return 'ABSENT';
    const added=table==='knowledge_chunks'?await ngramState(connection,actual):table==='encrypted_secrets'?
      await extraIndexState(connection,table,rewrapIndex,rewrapColumns,actual):table==='budget_reservations'?
      await extraIndexState(connection,table,reservationExpiryIndex,expirationColumns,actual):table==='usage_ledger'?
      await extraIndexState(connection,table,usageReservationIndex,usageReservationColumns,actual):'ABSENT';
    if(added==='CONFLICT')return 'CONFLICT';
    if(actual.table.engine!=='InnoDB'||!String(actual.table.collation).startsWith('utf8mb4_')||actual.columns.length!==expected.length||
      actual.indexes.length!==indexes.reduce((count,index)=>count+index.columns.length,added==='APPLIED'?
        (table==='knowledge_chunks'?1:table==='usage_ledger'?2:3):0))return 'CONFLICT';
    for(const e of expected){
      const column=actual.columns.find(c=>c.name===e.name);
      const rule=columnRules.get(e.name)!;
      if(!column||String(column.type).toLowerCase()!==e.type||(column.nullable==='YES')!==e.nullable||
        (column.charset!==null&&column.charset!=='utf8mb4'))return 'CONFLICT';
      const actualDefault=column.defaultValue===null?null:String(column.defaultValue);
      const expectedDefault=rule.defaultValue;
      if((expectedDefault?.startsWith('CURRENT_TIMESTAMP')?actualDefault?.toUpperCase():actualDefault)!==expectedDefault||
        String(column.extra).toLowerCase().replace('default_generated','').trim()!==rule.update)return 'CONFLICT';
    }
    for(const index of indexes){
      const parts=actual.indexes.filter(part=>part.name===index.name);
      if(parts.length!==index.columns.length||parts.some((part,i)=>part.columnName!==index.columns[i]||
        (Number(part.nonUnique)===0)!==index.unique||part.prefixLength!==null||part.direction!=='A'||part.indexType!=='BTREE'||
        part.visible!=='YES'))return 'CONFLICT';
    }
    return 'APPLIED';
  }};
}
export const migrations:readonly Migration[]=[{
  version:1,name:'bootstrap_config_snapshot',steps:[createTable('system_config_snapshots','system_config_snapshots',
    `CREATE TABLE system_config_snapshots (
      scope_id VARCHAR(64) NOT NULL PRIMARY KEY,release_id CHAR(36) NOT NULL,
      values_json JSON NOT NULL,active BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    ) CHARACTER SET utf8mb4`,[
      {name:'scope_id',type:'varchar(64)',nullable:false},{name:'release_id',type:'char(36)',nullable:false},
      {name:'values_json',type:'json',nullable:false},{name:'active',type:'tinyint(1)',nullable:false},
      {name:'updated_at',type:'datetime(3)',nullable:false}
    ])]
},{
  version:2,name:'encrypted_cloud_configuration',steps:[
    createTable('encryption_profiles','encryption_profiles',`CREATE TABLE encryption_profiles (
      profile_id VARCHAR(64) NOT NULL PRIMARY KEY,active_key_id VARCHAR(64) NOT NULL,
      public_key_fingerprint CHAR(64) NOT NULL,wrap_algorithm VARCHAR(32) NOT NULL,
      content_algorithm VARCHAR(32) NOT NULL,crypto_version INT NOT NULL,state VARCHAR(16) NOT NULL
    ) CHARACTER SET utf8mb4`,[
      {name:'profile_id',type:'varchar(64)',nullable:false},{name:'active_key_id',type:'varchar(64)',nullable:false},
      {name:'public_key_fingerprint',type:'char(64)',nullable:false},{name:'wrap_algorithm',type:'varchar(32)',nullable:false},
      {name:'content_algorithm',type:'varchar(32)',nullable:false},{name:'crypto_version',type:'int',nullable:false},
      {name:'state',type:'varchar(16)',nullable:false}
    ]),
    createTable('encrypted_secrets','encrypted_secrets',`CREATE TABLE encrypted_secrets (
      secret_id CHAR(36) NOT NULL,secret_version INT NOT NULL,database_scope VARCHAR(64) NOT NULL,
      scope_type VARCHAR(32) NOT NULL,scope_id VARCHAR(64) NOT NULL,config_key VARCHAR(128) NOT NULL,
      ciphertext MEDIUMBLOB NOT NULL,nonce BINARY(12) NOT NULL,auth_tag BINARY(16) NOT NULL,
      encrypted_dek VARBINARY(1024) NOT NULL,key_id VARCHAR(64) NOT NULL,
      encryption_profile_id VARCHAR(64) NOT NULL,aad_version INT NOT NULL,crypto_version INT NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),revoked_at DATETIME(3) NULL,
      PRIMARY KEY(secret_id,secret_version)
    ) CHARACTER SET utf8mb4`,[
      {name:'secret_id',type:'char(36)',nullable:false},{name:'secret_version',type:'int',nullable:false},
      {name:'database_scope',type:'varchar(64)',nullable:false},{name:'scope_type',type:'varchar(32)',nullable:false},
      {name:'scope_id',type:'varchar(64)',nullable:false},{name:'config_key',type:'varchar(128)',nullable:false},
      {name:'ciphertext',type:'mediumblob',nullable:false},{name:'nonce',type:'binary(12)',nullable:false},
      {name:'auth_tag',type:'binary(16)',nullable:false},{name:'encrypted_dek',type:'varbinary(1024)',nullable:false},
      {name:'key_id',type:'varchar(64)',nullable:false},{name:'encryption_profile_id',type:'varchar(64)',nullable:false},
      {name:'aad_version',type:'int',nullable:false},{name:'crypto_version',type:'int',nullable:false},
      {name:'created_at',type:'datetime(3)',nullable:false},{name:'revoked_at',type:'datetime(3)',nullable:true}
    ])
  ]
},{
  version:3,name:'configuration_revisions_and_publications',steps:[
    createTable('config_definitions','config_definitions',`CREATE TABLE config_definitions (
      config_key VARCHAR(128) NOT NULL PRIMARY KEY,value_type VARCHAR(24) NOT NULL,
      is_secret BOOLEAN NOT NULL DEFAULT FALSE,apply_mode VARCHAR(24) NOT NULL,
      default_json JSON NULL,validation_json JSON NOT NULL,description VARCHAR(512) NOT NULL DEFAULT '',
      definition_version INT NOT NULL DEFAULT 1,enabled BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
    ) CHARACTER SET utf8mb4`,[
      {name:'config_key',type:'varchar(128)',nullable:false},{name:'value_type',type:'varchar(24)',nullable:false},
      {name:'is_secret',type:'tinyint(1)',nullable:false},{name:'apply_mode',type:'varchar(24)',nullable:false},
      {name:'default_json',type:'json',nullable:true},{name:'validation_json',type:'json',nullable:false},
      {name:'description',type:'varchar(512)',nullable:false},{name:'definition_version',type:'int',nullable:false},
      {name:'enabled',type:'tinyint(1)',nullable:false},{name:'updated_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('config_revisions','config_revisions',`CREATE TABLE config_revisions (
      revision_id CHAR(36) NOT NULL PRIMARY KEY,scope_type VARCHAR(32) NOT NULL,scope_id VARCHAR(64) NOT NULL,
      config_key VARCHAR(128) NOT NULL,value_json JSON NULL,secret_id CHAR(36) NULL,secret_version INT NULL,
      revision_no INT NOT NULL,status VARCHAR(16) NOT NULL,created_by CHAR(36) NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      UNIQUE KEY uq_config_revision(scope_type,scope_id,config_key,revision_no),
      KEY ix_config_revision_lookup(scope_type,scope_id,config_key,status)
    ) CHARACTER SET utf8mb4`,[
      {name:'revision_id',type:'char(36)',nullable:false},{name:'scope_type',type:'varchar(32)',nullable:false},
      {name:'scope_id',type:'varchar(64)',nullable:false},{name:'config_key',type:'varchar(128)',nullable:false},
      {name:'value_json',type:'json',nullable:true},{name:'secret_id',type:'char(36)',nullable:true},
      {name:'secret_version',type:'int',nullable:true},{name:'revision_no',type:'int',nullable:false},
      {name:'status',type:'varchar(16)',nullable:false},{name:'created_by',type:'char(36)',nullable:false},
      {name:'created_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('config_releases','config_releases',`CREATE TABLE config_releases (
      release_id CHAR(36) NOT NULL PRIMARY KEY,scope_type VARCHAR(32) NOT NULL,scope_id VARCHAR(64) NOT NULL,
      status VARCHAR(16) NOT NULL,config_json JSON NOT NULL,created_by CHAR(36) NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),published_at DATETIME(3) NULL,
      KEY ix_config_release_scope(scope_type,scope_id,status,created_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'release_id',type:'char(36)',nullable:false},{name:'scope_type',type:'varchar(32)',nullable:false},
      {name:'scope_id',type:'varchar(64)',nullable:false},{name:'status',type:'varchar(16)',nullable:false},
      {name:'config_json',type:'json',nullable:false},{name:'created_by',type:'char(36)',nullable:false},
      {name:'created_at',type:'datetime(3)',nullable:false},{name:'published_at',type:'datetime(3)',nullable:true}
    ])
  ]
},{
  version:4,name:'identity_meetings_events_leases_and_usage',steps:[
    createTable('users','users',`CREATE TABLE users (
      user_id CHAR(36) NOT NULL PRIMARY KEY,email VARCHAR(320) NOT NULL UNIQUE,password_hash VARCHAR(255) NOT NULL,
      tenant_id VARCHAR(64) NOT NULL,enabled BOOLEAN NOT NULL DEFAULT TRUE,authz_epoch BIGINT UNSIGNED NOT NULL DEFAULT 1,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
    ) CHARACTER SET utf8mb4`,[
      {name:'user_id',type:'char(36)',nullable:false},{name:'email',type:'varchar(320)',nullable:false},
      {name:'password_hash',type:'varchar(255)',nullable:false},{name:'tenant_id',type:'varchar(64)',nullable:false},
      {name:'enabled',type:'tinyint(1)',nullable:false},{name:'authz_epoch',type:'bigint unsigned',nullable:false},
      {name:'created_at',type:'datetime(3)',nullable:false},{name:'updated_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('refresh_tokens','refresh_tokens',`CREATE TABLE refresh_tokens (
      token_id CHAR(36) NOT NULL PRIMARY KEY,user_id CHAR(36) NOT NULL,token_hash BINARY(32) NOT NULL UNIQUE,
      family_id CHAR(36) NOT NULL,expires_at DATETIME(3) NOT NULL,consumed_at DATETIME(3) NULL,
      revoked_at DATETIME(3) NULL,created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY ix_refresh_user(user_id,revoked_at,expires_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'token_id',type:'char(36)',nullable:false},{name:'user_id',type:'char(36)',nullable:false},
      {name:'token_hash',type:'binary(32)',nullable:false},{name:'family_id',type:'char(36)',nullable:false},
      {name:'expires_at',type:'datetime(3)',nullable:false},{name:'consumed_at',type:'datetime(3)',nullable:true},
      {name:'revoked_at',type:'datetime(3)',nullable:true},{name:'created_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('auth_sessions','auth_sessions',`CREATE TABLE auth_sessions (
      session_id CHAR(36) NOT NULL PRIMARY KEY,user_id CHAR(36) NOT NULL,access_token_hash BINARY(32) NOT NULL UNIQUE,
      authz_epoch BIGINT UNSIGNED NOT NULL,expires_at DATETIME(3) NOT NULL,revoked_at DATETIME(3) NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),KEY ix_auth_user(user_id,expires_at,revoked_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'session_id',type:'char(36)',nullable:false},{name:'user_id',type:'char(36)',nullable:false},
      {name:'access_token_hash',type:'binary(32)',nullable:false},{name:'authz_epoch',type:'bigint unsigned',nullable:false},
      {name:'expires_at',type:'datetime(3)',nullable:false},{name:'revoked_at',type:'datetime(3)',nullable:true},
      {name:'created_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('role_grants','role_grants',`CREATE TABLE role_grants (
      grant_id CHAR(36) NOT NULL PRIMARY KEY,user_id CHAR(36) NOT NULL,permission_code VARCHAR(128) NOT NULL,
      scope_type VARCHAR(32) NOT NULL,scope_id VARCHAR(128) NOT NULL,granted_by CHAR(36) NOT NULL,
      revoked_at DATETIME(3) NULL,created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY ix_grant_user(user_id,revoked_at,permission_code)
    ) CHARACTER SET utf8mb4`,[
      {name:'grant_id',type:'char(36)',nullable:false},{name:'user_id',type:'char(36)',nullable:false},
      {name:'permission_code',type:'varchar(128)',nullable:false},{name:'scope_type',type:'varchar(32)',nullable:false},
      {name:'scope_id',type:'varchar(128)',nullable:false},{name:'granted_by',type:'char(36)',nullable:false},
      {name:'revoked_at',type:'datetime(3)',nullable:true},{name:'created_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('audit_log','audit_log',`CREATE TABLE audit_log (
      audit_id CHAR(36) NOT NULL PRIMARY KEY,actor_id CHAR(36) NOT NULL,action_code VARCHAR(128) NOT NULL,
      resource_type VARCHAR(64) NOT NULL,resource_id VARCHAR(128) NOT NULL,details_json JSON NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY ix_audit_actor(actor_id,created_at),KEY ix_audit_resource(resource_type,resource_id,created_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'audit_id',type:'char(36)',nullable:false},{name:'actor_id',type:'char(36)',nullable:false},
      {name:'action_code',type:'varchar(128)',nullable:false},{name:'resource_type',type:'varchar(64)',nullable:false},
      {name:'resource_id',type:'varchar(128)',nullable:false},{name:'details_json',type:'json',nullable:false},
      {name:'created_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('meetings','meetings',`CREATE TABLE meetings (
      meeting_id CHAR(36) NOT NULL PRIMARY KEY,tenant_id VARCHAR(64) NOT NULL,owner_id CHAR(36) NOT NULL,
      status VARCHAR(16) NOT NULL,started_at DATETIME(3) NOT NULL,ended_at DATETIME(3) NULL,
      last_event_seq BIGINT UNSIGNED NOT NULL DEFAULT 0,row_version BIGINT UNSIGNED NOT NULL DEFAULT 1,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),KEY ix_meeting_owner(owner_id,status,started_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'meeting_id',type:'char(36)',nullable:false},{name:'tenant_id',type:'varchar(64)',nullable:false},
      {name:'owner_id',type:'char(36)',nullable:false},{name:'status',type:'varchar(16)',nullable:false},
      {name:'started_at',type:'datetime(3)',nullable:false},{name:'ended_at',type:'datetime(3)',nullable:true},
      {name:'last_event_seq',type:'bigint unsigned',nullable:false},{name:'row_version',type:'bigint unsigned',nullable:false},
      {name:'created_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('meeting_events','meeting_events',`CREATE TABLE meeting_events (
      meeting_id CHAR(36) NOT NULL,event_seq BIGINT UNSIGNED NOT NULL,event_id CHAR(36) NOT NULL,
      producer_id CHAR(36) NOT NULL,producer_epoch BIGINT UNSIGNED NOT NULL,producer_seq BIGINT UNSIGNED NOT NULL,
      kind VARCHAR(64) NOT NULL,payload_json JSON NOT NULL,created_at DATETIME(3) NOT NULL,
      PRIMARY KEY(meeting_id,event_seq),UNIQUE KEY uq_event_id(meeting_id,event_id),
      UNIQUE KEY uq_producer_seq(meeting_id,producer_id,producer_epoch,producer_seq)
    ) CHARACTER SET utf8mb4`,[
      {name:'meeting_id',type:'char(36)',nullable:false},{name:'event_seq',type:'bigint unsigned',nullable:false},
      {name:'event_id',type:'char(36)',nullable:false},{name:'producer_id',type:'char(36)',nullable:false},
      {name:'producer_epoch',type:'bigint unsigned',nullable:false},{name:'producer_seq',type:'bigint unsigned',nullable:false},
      {name:'kind',type:'varchar(64)',nullable:false},{name:'payload_json',type:'json',nullable:false},
      {name:'created_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('event_outbox','event_outbox',`CREATE TABLE event_outbox (
      outbox_id CHAR(36) NOT NULL PRIMARY KEY,aggregate_type VARCHAR(32) NOT NULL,aggregate_id CHAR(36) NOT NULL,
      event_type VARCHAR(64) NOT NULL,payload_json JSON NOT NULL,status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
      attempts INT NOT NULL DEFAULT 0,available_at DATETIME(3) NOT NULL,locked_until DATETIME(3) NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),KEY ix_outbox_poll(status,available_at,locked_until)
    ) CHARACTER SET utf8mb4`,[
      {name:'outbox_id',type:'char(36)',nullable:false},{name:'aggregate_type',type:'varchar(32)',nullable:false},
      {name:'aggregate_id',type:'char(36)',nullable:false},{name:'event_type',type:'varchar(64)',nullable:false},
      {name:'payload_json',type:'json',nullable:false},{name:'status',type:'varchar(16)',nullable:false},
      {name:'attempts',type:'int',nullable:false},{name:'available_at',type:'datetime(3)',nullable:false},
      {name:'locked_until',type:'datetime(3)',nullable:true},{name:'created_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('analysis_leases','analysis_leases',`CREATE TABLE analysis_leases (
      meeting_id CHAR(36) NOT NULL PRIMARY KEY,owner_device_id CHAR(36) NOT NULL,lease_epoch BIGINT UNSIGNED NOT NULL,
      lease_until DATETIME(3) NOT NULL,updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      KEY ix_lease_expiry(lease_until)
    ) CHARACTER SET utf8mb4`,[
      {name:'meeting_id',type:'char(36)',nullable:false},{name:'owner_device_id',type:'char(36)',nullable:false},
      {name:'lease_epoch',type:'bigint unsigned',nullable:false},{name:'lease_until',type:'datetime(3)',nullable:false},
      {name:'updated_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('usage_ledger','usage_ledger',`CREATE TABLE usage_ledger (
      usage_id CHAR(36) NOT NULL PRIMARY KEY,tenant_id VARCHAR(64) NOT NULL,meeting_id CHAR(36) NULL,
      reservation_id CHAR(36) NULL,provider VARCHAR(64) NOT NULL,model VARCHAR(128) NOT NULL,
      input_units BIGINT UNSIGNED NOT NULL DEFAULT 0,output_units BIGINT UNSIGNED NOT NULL DEFAULT 0,
      amount_micros BIGINT UNSIGNED NOT NULL DEFAULT 0,status VARCHAR(16) NOT NULL,
      idempotency_key VARCHAR(128) NOT NULL UNIQUE,created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY ix_usage_tenant(tenant_id,created_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'usage_id',type:'char(36)',nullable:false},{name:'tenant_id',type:'varchar(64)',nullable:false},
      {name:'meeting_id',type:'char(36)',nullable:true},{name:'reservation_id',type:'char(36)',nullable:true},
      {name:'provider',type:'varchar(64)',nullable:false},{name:'model',type:'varchar(128)',nullable:false},
      {name:'input_units',type:'bigint unsigned',nullable:false},{name:'output_units',type:'bigint unsigned',nullable:false},
      {name:'amount_micros',type:'bigint unsigned',nullable:false},{name:'status',type:'varchar(16)',nullable:false},
      {name:'idempotency_key',type:'varchar(128)',nullable:false},{name:'created_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('budget_limits','budget_limits',`CREATE TABLE budget_limits (
      tenant_id VARCHAR(64) NOT NULL,period_start DATE NOT NULL,period_end DATE NOT NULL,
      limit_micros BIGINT UNSIGNED NOT NULL,enabled BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY(tenant_id,period_start)
    ) CHARACTER SET utf8mb4`,[
      {name:'tenant_id',type:'varchar(64)',nullable:false},{name:'period_start',type:'date',nullable:false},
      {name:'period_end',type:'date',nullable:false},{name:'limit_micros',type:'bigint unsigned',nullable:false},
      {name:'enabled',type:'tinyint(1)',nullable:false},{name:'updated_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('budget_reservations','budget_reservations',`CREATE TABLE budget_reservations (
      reservation_id CHAR(36) NOT NULL PRIMARY KEY,tenant_id VARCHAR(64) NOT NULL,meeting_id CHAR(36) NULL,
      amount_micros BIGINT UNSIGNED NOT NULL,status VARCHAR(16) NOT NULL,idempotency_key VARCHAR(128) NOT NULL UNIQUE,
      expires_at DATETIME(3) NOT NULL,settled_micros BIGINT UNSIGNED NULL,created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY ix_reservation_tenant(tenant_id,status,expires_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'reservation_id',type:'char(36)',nullable:false},{name:'tenant_id',type:'varchar(64)',nullable:false},
      {name:'meeting_id',type:'char(36)',nullable:true},{name:'amount_micros',type:'bigint unsigned',nullable:false},
      {name:'status',type:'varchar(16)',nullable:false},{name:'idempotency_key',type:'varchar(128)',nullable:false},
      {name:'expires_at',type:'datetime(3)',nullable:false},{name:'settled_micros',type:'bigint unsigned',nullable:true},
      {name:'created_at',type:'datetime(3)',nullable:false}
    ])
  ]
},{
  version:5,name:'event_producer_cursors',steps:[
    createTable('event_producer_cursors','event_producer_cursors',`CREATE TABLE event_producer_cursors (
      meeting_id CHAR(36) NOT NULL,producer_id CHAR(36) NOT NULL,producer_epoch BIGINT UNSIGNED NOT NULL,
      last_producer_seq BIGINT UNSIGNED NOT NULL,updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY(meeting_id,producer_id,producer_epoch)
    ) CHARACTER SET utf8mb4`,[
      {name:'meeting_id',type:'char(36)',nullable:false},{name:'producer_id',type:'char(36)',nullable:false},
      {name:'producer_epoch',type:'bigint unsigned',nullable:false},{name:'last_producer_seq',type:'bigint unsigned',nullable:false},
      {name:'updated_at',type:'datetime(3)',nullable:false}
    ])
  ]
},{
  version:6,name:'permission_catalog',steps:[
    createTable('permission_catalog','permission_catalog',`CREATE TABLE permission_catalog (
      permission_code VARCHAR(128) NOT NULL PRIMARY KEY,label VARCHAR(128) NOT NULL,
      allowed_scopes_json JSON NOT NULL,enabled BOOLEAN NOT NULL DEFAULT TRUE,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
    ) CHARACTER SET utf8mb4`,[
      {name:'permission_code',type:'varchar(128)',nullable:false},{name:'label',type:'varchar(128)',nullable:false},
      {name:'allowed_scopes_json',type:'json',nullable:false},{name:'enabled',type:'tinyint(1)',nullable:false},
      {name:'updated_at',type:'datetime(3)',nullable:false}
    ])
  ]
},{
  version:7,name:'meeting_summary_jobs',steps:[
    createTable('summary_jobs','summary_jobs',`CREATE TABLE summary_jobs (
      meeting_id CHAR(36) NOT NULL PRIMARY KEY,job_id CHAR(36) NOT NULL UNIQUE,
      snapshot_seq BIGINT UNSIGNED NOT NULL,status VARCHAR(16) NOT NULL,
      attempt INT UNSIGNED NOT NULL DEFAULT 0,lease_until DATETIME(3) NULL,
      error_code VARCHAR(64) NULL,result_json JSON NULL,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      KEY ix_summary_claim(status,lease_until,updated_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'meeting_id',type:'char(36)',nullable:false},{name:'job_id',type:'char(36)',nullable:false},
      {name:'snapshot_seq',type:'bigint unsigned',nullable:false},{name:'status',type:'varchar(16)',nullable:false},
      {name:'attempt',type:'int unsigned',nullable:false},{name:'lease_until',type:'datetime(3)',nullable:true},
      {name:'error_code',type:'varchar(64)',nullable:true},{name:'result_json',type:'json',nullable:true},
      {name:'updated_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('summary_checkpoints','summary_checkpoints',`CREATE TABLE summary_checkpoints (
      meeting_id CHAR(36) NOT NULL,input_hash CHAR(64) NOT NULL,result_json JSON NOT NULL,
      PRIMARY KEY(meeting_id,input_hash)
    ) CHARACTER SET utf8mb4`,[
      {name:'meeting_id',type:'char(36)',nullable:false},{name:'input_hash',type:'char(64)',nullable:false},
      {name:'result_json',type:'json',nullable:false}
    ])
  ]
},{
  version:8,name:'knowledge_file_ingest',steps:[
    createTable('knowledge_libraries','knowledge_libraries',`CREATE TABLE knowledge_libraries (
      kb_id CHAR(36) NOT NULL PRIMARY KEY,tenant_id VARCHAR(64) NOT NULL,owner_id CHAR(36) NOT NULL,
      name VARCHAR(120) NOT NULL,status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
      quota_bytes BIGINT UNSIGNED NOT NULL DEFAULT 524288000,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY ix_kb_owner(tenant_id,owner_id,status,created_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'kb_id',type:'char(36)',nullable:false},{name:'tenant_id',type:'varchar(64)',nullable:false},
      {name:'owner_id',type:'char(36)',nullable:false},{name:'name',type:'varchar(120)',nullable:false},
      {name:'status',type:'varchar(16)',nullable:false},{name:'quota_bytes',type:'bigint unsigned',nullable:false},
      {name:'created_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('knowledge_files','knowledge_files',`CREATE TABLE knowledge_files (
      file_id CHAR(36) NOT NULL PRIMARY KEY,kb_id CHAR(36) NOT NULL,tenant_id VARCHAR(64) NOT NULL,owner_id CHAR(36) NOT NULL,
      command_id CHAR(36) NOT NULL,file_name VARCHAR(200) NOT NULL,size_bytes INT UNSIGNED NOT NULL,
      sha256 CHAR(64) NOT NULL,mime VARCHAR(100) NOT NULL,storage_id CHAR(64) NOT NULL,object_key VARCHAR(200) NOT NULL UNIQUE,
      status VARCHAR(16) NOT NULL,expires_at DATETIME(3) NOT NULL,upload_id VARCHAR(256) NULL,parts_json JSON NOT NULL,
      ticket_hash BINARY(32) NULL,ticket_expires_at DATETIME(3) NULL,
      error_code VARCHAR(64) NULL,cleanup_status VARCHAR(16) NOT NULL DEFAULT 'NONE',
      next_check_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      UNIQUE KEY uq_file_command(tenant_id,owner_id,command_id),KEY ix_file_quota(kb_id,status),
      KEY ix_file_duplicate(kb_id,sha256,status),KEY ix_file_verify(status,next_check_at),
      KEY ix_file_expire(status,expires_at),KEY ix_file_cleanup(cleanup_status,next_check_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'file_id',type:'char(36)',nullable:false},{name:'kb_id',type:'char(36)',nullable:false},
      {name:'tenant_id',type:'varchar(64)',nullable:false},{name:'owner_id',type:'char(36)',nullable:false},
      {name:'command_id',type:'char(36)',nullable:false},{name:'file_name',type:'varchar(200)',nullable:false},
      {name:'size_bytes',type:'int unsigned',nullable:false},{name:'sha256',type:'char(64)',nullable:false},
      {name:'mime',type:'varchar(100)',nullable:false},{name:'storage_id',type:'char(64)',nullable:false},
      {name:'object_key',type:'varchar(200)',nullable:false},{name:'status',type:'varchar(16)',nullable:false},
      {name:'expires_at',type:'datetime(3)',nullable:false},{name:'upload_id',type:'varchar(256)',nullable:true},
      {name:'parts_json',type:'json',nullable:false},{name:'ticket_hash',type:'binary(32)',nullable:true},
      {name:'ticket_expires_at',type:'datetime(3)',nullable:true},{name:'error_code',type:'varchar(64)',nullable:true},
      {name:'cleanup_status',type:'varchar(16)',nullable:false},{name:'next_check_at',type:'datetime(3)',nullable:false},
      {name:'created_at',type:'datetime(3)',nullable:false}
    ])
  ]
},{
  version:9,name:'knowledge_document_drafts',steps:[
    createTable('knowledge_documents','knowledge_documents',`CREATE TABLE knowledge_documents (
      document_id CHAR(36) NOT NULL PRIMARY KEY,kb_id CHAR(36) NOT NULL,tenant_id VARCHAR(64) NOT NULL,owner_id CHAR(36) NOT NULL,
      title VARCHAR(200) NOT NULL,latest_version INT UNSIGNED NOT NULL,active_version INT UNSIGNED NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),KEY ix_documents_kb(kb_id,status,created_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'document_id',type:'char(36)',nullable:false},{name:'kb_id',type:'char(36)',nullable:false},
      {name:'tenant_id',type:'varchar(64)',nullable:false},{name:'owner_id',type:'char(36)',nullable:false},
      {name:'title',type:'varchar(200)',nullable:false},{name:'latest_version',type:'int unsigned',nullable:false},
      {name:'active_version',type:'int unsigned',nullable:true},{name:'status',type:'varchar(16)',nullable:false},
      {name:'created_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('knowledge_document_versions','knowledge_document_versions',`CREATE TABLE knowledge_document_versions (
      version_id CHAR(36) NOT NULL PRIMARY KEY,document_id CHAR(36) NOT NULL,version_no INT UNSIGNED NOT NULL,
      file_id CHAR(36) NOT NULL,created_by CHAR(36) NOT NULL,command_id CHAR(36) NOT NULL,
      state VARCHAR(24) NOT NULL,parse_status VARCHAR(16) NOT NULL,attempts INT UNSIGNED NOT NULL DEFAULT 0,
      lease_token CHAR(36) NULL,lease_until DATETIME(3) NULL,next_check_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      error_code VARCHAR(64) NULL,normalized_hash CHAR(64) NULL,parser_version VARCHAR(48) NULL,
      tokenizer VARCHAR(48) NULL,chunk_count INT UNSIGNED NOT NULL DEFAULT 0,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      UNIQUE KEY uq_document_version(document_id,version_no),UNIQUE KEY uq_document_command(created_by,command_id),
      KEY ix_document_parse(parse_status,next_check_at,lease_until),KEY ix_document_file(file_id,version_id)
    ) CHARACTER SET utf8mb4`,[
      {name:'version_id',type:'char(36)',nullable:false},{name:'document_id',type:'char(36)',nullable:false},
      {name:'version_no',type:'int unsigned',nullable:false},{name:'file_id',type:'char(36)',nullable:false},
      {name:'created_by',type:'char(36)',nullable:false},{name:'command_id',type:'char(36)',nullable:false},
      {name:'state',type:'varchar(24)',nullable:false},{name:'parse_status',type:'varchar(16)',nullable:false},
      {name:'attempts',type:'int unsigned',nullable:false},{name:'lease_token',type:'char(36)',nullable:true},
      {name:'lease_until',type:'datetime(3)',nullable:true},{name:'next_check_at',type:'datetime(3)',nullable:false},
      {name:'error_code',type:'varchar(64)',nullable:true},{name:'normalized_hash',type:'char(64)',nullable:true},
      {name:'parser_version',type:'varchar(48)',nullable:true},{name:'tokenizer',type:'varchar(48)',nullable:true},
      {name:'chunk_count',type:'int unsigned',nullable:false},{name:'created_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('knowledge_chunks','knowledge_chunks',`CREATE TABLE knowledge_chunks (
      version_id CHAR(36) NOT NULL,ordinal INT UNSIGNED NOT NULL,chunk_id CHAR(36) NOT NULL UNIQUE,
      content_hash CHAR(64) NOT NULL,token_count INT UNSIGNED NOT NULL,text_body MEDIUMTEXT NOT NULL,
      title_path JSON NOT NULL,locators JSON NOT NULL,PRIMARY KEY(version_id,ordinal)
    ) CHARACTER SET utf8mb4`,[
      {name:'version_id',type:'char(36)',nullable:false},{name:'ordinal',type:'int unsigned',nullable:false},
      {name:'chunk_id',type:'char(36)',nullable:false},{name:'content_hash',type:'char(64)',nullable:false},
      {name:'token_count',type:'int unsigned',nullable:false},{name:'text_body',type:'mediumtext',nullable:false},
      {name:'title_path',type:'json',nullable:false},{name:'locators',type:'json',nullable:false}
    ])
  ]
},{
  version:10,name:'knowledge_index_publish',steps:[
    createTable('knowledge_index_catalog','knowledge_index_catalog',`CREATE TABLE knowledge_index_catalog (
      kb_id CHAR(36) NOT NULL PRIMARY KEY,profile_id CHAR(64) NOT NULL,generation CHAR(36) NOT NULL
    ) CHARACTER SET utf8mb4`,[
      {name:'kb_id',type:'char(36)',nullable:false},{name:'profile_id',type:'char(64)',nullable:false},
      {name:'generation',type:'char(36)',nullable:false}
    ]),
    createTable('knowledge_index_jobs','knowledge_index_jobs',`CREATE TABLE knowledge_index_jobs (
      job_id CHAR(36) NOT NULL PRIMARY KEY,document_id CHAR(36) NOT NULL,version_id CHAR(36) NOT NULL UNIQUE,
      profile_id CHAR(64) NOT NULL,generation CHAR(36) NOT NULL,approved_by CHAR(36) NOT NULL,
      status VARCHAR(16) NOT NULL,completed_chunks INT UNSIGNED NOT NULL DEFAULT 0,
      chunk_count INT UNSIGNED NOT NULL,failures INT UNSIGNED NOT NULL DEFAULT 0,
      attempts INT UNSIGNED NOT NULL DEFAULT 0,lease_token CHAR(36) NULL,lease_until DATETIME(3) NULL,
      next_check_at DATETIME(3) NOT NULL,job_deadline DATETIME(3) NOT NULL,error_code VARCHAR(64) NULL,
      KEY ix_knowledge_index_work(status,next_check_at,lease_until),KEY ix_knowledge_index_document(document_id,status)
    ) CHARACTER SET utf8mb4`,[
      {name:'job_id',type:'char(36)',nullable:false},{name:'document_id',type:'char(36)',nullable:false},
      {name:'version_id',type:'char(36)',nullable:false},{name:'profile_id',type:'char(64)',nullable:false},
      {name:'generation',type:'char(36)',nullable:false},{name:'approved_by',type:'char(36)',nullable:false},
      {name:'status',type:'varchar(16)',nullable:false},{name:'completed_chunks',type:'int unsigned',nullable:false},
      {name:'chunk_count',type:'int unsigned',nullable:false},{name:'failures',type:'int unsigned',nullable:false},
      {name:'attempts',type:'int unsigned',nullable:false},{name:'lease_token',type:'char(36)',nullable:true},
      {name:'lease_until',type:'datetime(3)',nullable:true},{name:'next_check_at',type:'datetime(3)',nullable:false},
      {name:'job_deadline',type:'datetime(3)',nullable:false},{name:'error_code',type:'varchar(64)',nullable:true}
    ]),
    createTable('knowledge_index_commands','knowledge_index_commands',`CREATE TABLE knowledge_index_commands (
      actor_id CHAR(36) NOT NULL,command_id CHAR(36) NOT NULL,job_id CHAR(36) NOT NULL,
      request_hash CHAR(64) NOT NULL,PRIMARY KEY(actor_id,command_id)
    ) CHARACTER SET utf8mb4`,[
      {name:'actor_id',type:'char(36)',nullable:false},{name:'command_id',type:'char(36)',nullable:false},
      {name:'job_id',type:'char(36)',nullable:false},{name:'request_hash',type:'char(64)',nullable:false}
    ])
  ]
},{
  version:11,name:'knowledge_tombstones',steps:[
    createTable('knowledge_library_control','knowledge_library_control',`CREATE TABLE knowledge_library_control (
      kb_id CHAR(36) NOT NULL PRIMARY KEY,row_version BIGINT UNSIGNED NOT NULL DEFAULT 1
    ) CHARACTER SET utf8mb4`,[
      {name:'kb_id',type:'char(36)',nullable:false},{name:'row_version',type:'bigint unsigned',nullable:false}
    ]),
    createTable('knowledge_tombstones','knowledge_tombstones',`CREATE TABLE knowledge_tombstones (
      cleanup_id CHAR(36) NOT NULL PRIMARY KEY,resource_kind VARCHAR(16) NOT NULL,resource_id CHAR(36) NOT NULL,
      tenant_id VARCHAR(64) NOT NULL,kb_id CHAR(36) NOT NULL,actor_id CHAR(36) NOT NULL,
      status VARCHAR(16) NOT NULL,phase VARCHAR(16) NOT NULL,position_json JSON NOT NULL,
      attempts INT UNSIGNED NOT NULL DEFAULT 0,failures INT UNSIGNED NOT NULL DEFAULT 0,
      lease_token CHAR(36) NULL,lease_until DATETIME(3) NULL,next_at DATETIME(3) NOT NULL,
      error_code VARCHAR(64) NULL,deleted_at DATETIME(3) NOT NULL,completed_at DATETIME(3) NULL,
      UNIQUE KEY uq_knowledge_tombstone(resource_kind,resource_id),KEY ix_knowledge_cleanup(status,next_at,lease_until),
      KEY ix_knowledge_cleanup_library(kb_id,resource_kind,status)
    ) CHARACTER SET utf8mb4`,[
      {name:'cleanup_id',type:'char(36)',nullable:false},{name:'resource_kind',type:'varchar(16)',nullable:false},
      {name:'resource_id',type:'char(36)',nullable:false},{name:'tenant_id',type:'varchar(64)',nullable:false},
      {name:'kb_id',type:'char(36)',nullable:false},{name:'actor_id',type:'char(36)',nullable:false},
      {name:'status',type:'varchar(16)',nullable:false},{name:'phase',type:'varchar(16)',nullable:false},
      {name:'position_json',type:'json',nullable:false},{name:'attempts',type:'int unsigned',nullable:false},
      {name:'failures',type:'int unsigned',nullable:false},{name:'lease_token',type:'char(36)',nullable:true},
      {name:'lease_until',type:'datetime(3)',nullable:true},{name:'next_at',type:'datetime(3)',nullable:false},
      {name:'error_code',type:'varchar(64)',nullable:true},{name:'deleted_at',type:'datetime(3)',nullable:false},
      {name:'completed_at',type:'datetime(3)',nullable:true}
    ]),
    createTable('knowledge_cleanup_files','knowledge_cleanup_files',`CREATE TABLE knowledge_cleanup_files (
      cleanup_id CHAR(36) NOT NULL,file_id CHAR(36) NOT NULL,status VARCHAR(16) NOT NULL,
      PRIMARY KEY(cleanup_id,file_id),KEY ix_cleanup_file_status(cleanup_id,status)
    ) CHARACTER SET utf8mb4`,[
      {name:'cleanup_id',type:'char(36)',nullable:false},{name:'file_id',type:'char(36)',nullable:false},
      {name:'status',type:'varchar(16)',nullable:false}
    ]),
    createTable('knowledge_lifecycle_commands','knowledge_lifecycle_commands',`CREATE TABLE knowledge_lifecycle_commands (
      actor_id CHAR(36) NOT NULL,command_id CHAR(36) NOT NULL,request_hash CHAR(64) NOT NULL,
      receipt JSON NOT NULL,PRIMARY KEY(actor_id,command_id)
    ) CHARACTER SET utf8mb4`,[
      {name:'actor_id',type:'char(36)',nullable:false},{name:'command_id',type:'char(36)',nullable:false},
      {name:'request_hash',type:'char(64)',nullable:false},{name:'receipt',type:'json',nullable:false}
    ]),
    createTable('knowledge_restore_receipts','knowledge_restore_receipts',`CREATE TABLE knowledge_restore_receipts (
      journal_digest CHAR(64) NOT NULL PRIMARY KEY,source_schema VARCHAR(64) NOT NULL,
      entry_count INT UNSIGNED NOT NULL,replayed_at DATETIME(3) NOT NULL
    ) CHARACTER SET utf8mb4`,[
      {name:'journal_digest',type:'char(64)',nullable:false},{name:'source_schema',type:'varchar(64)',nullable:false},
      {name:'entry_count',type:'int unsigned',nullable:false},{name:'replayed_at',type:'datetime(3)',nullable:false}
    ])
  ]
},{
  version:12,name:'knowledge_index_generations',steps:[
    createTable('knowledge_generation_runs','knowledge_generation_runs',`CREATE TABLE knowledge_generation_runs (
      generation CHAR(36) NOT NULL PRIMARY KEY,kb_id CHAR(36) NOT NULL,tenant_id VARCHAR(64) NOT NULL,
      profile_id CHAR(64) NOT NULL,source_generation CHAR(36) NOT NULL,source_profile_id CHAR(64) NOT NULL,
      release_id CHAR(36) NOT NULL,actor_id CHAR(36) NOT NULL,approved_by CHAR(36) NOT NULL,command_id CHAR(36) NOT NULL,
      mirror_rollback BOOLEAN NOT NULL DEFAULT FALSE,
      state VARCHAR(16) NOT NULL,retire_generation CHAR(36) NULL,retire_profile_id CHAR(64) NULL,
      cursor_json JSON NOT NULL,next_at DATETIME(3) NOT NULL,rollback_until DATETIME(3) NULL,
      lease_token CHAR(36) NULL,lease_until DATETIME(3) NULL,
      attempts INT UNSIGNED NOT NULL DEFAULT 0,failures INT UNSIGNED NOT NULL DEFAULT 0,error_code VARCHAR(64) NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      UNIQUE KEY uq_knowledge_generation_cmd(actor_id,command_id),KEY ix_knowledge_generation_kb(kb_id,state),
      KEY ix_knowledge_generation_run(state,next_at,lease_until)
    ) CHARACTER SET utf8mb4`,[
      {name:'generation',type:'char(36)',nullable:false},{name:'kb_id',type:'char(36)',nullable:false},
      {name:'tenant_id',type:'varchar(64)',nullable:false},{name:'profile_id',type:'char(64)',nullable:false},
      {name:'source_generation',type:'char(36)',nullable:false},{name:'source_profile_id',type:'char(64)',nullable:false},
      {name:'release_id',type:'char(36)',nullable:false},{name:'actor_id',type:'char(36)',nullable:false},
      {name:'approved_by',type:'char(36)',nullable:false},
      {name:'command_id',type:'char(36)',nullable:false},{name:'state',type:'varchar(16)',nullable:false},
      {name:'mirror_rollback',type:'tinyint(1)',nullable:false},
      {name:'retire_generation',type:'char(36)',nullable:true},{name:'retire_profile_id',type:'char(64)',nullable:true},
      {name:'cursor_json',type:'json',nullable:false},{name:'next_at',type:'datetime(3)',nullable:false},
      {name:'rollback_until',type:'datetime(3)',nullable:true},
      {name:'lease_token',type:'char(36)',nullable:true},{name:'lease_until',type:'datetime(3)',nullable:true},
      {name:'attempts',type:'int unsigned',nullable:false},{name:'failures',type:'int unsigned',nullable:false},
      {name:'error_code',type:'varchar(64)',nullable:true},{name:'created_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('knowledge_generation_documents','knowledge_generation_documents',`CREATE TABLE knowledge_generation_documents (
      generation CHAR(36) NOT NULL,version_id CHAR(36) NOT NULL,document_id CHAR(36) NOT NULL,
      profile_id CHAR(64) NOT NULL,chunk_count INT UNSIGNED NOT NULL,completed_chunks INT UNSIGNED NOT NULL,
      state VARCHAR(16) NOT NULL,PRIMARY KEY(generation,version_id),KEY ix_knowledge_gen_doc(document_id,version_id,generation)
    ) CHARACTER SET utf8mb4`,[
      {name:'generation',type:'char(36)',nullable:false},{name:'version_id',type:'char(36)',nullable:false},
      {name:'document_id',type:'char(36)',nullable:false},{name:'profile_id',type:'char(64)',nullable:false},
      {name:'chunk_count',type:'int unsigned',nullable:false},{name:'completed_chunks',type:'int unsigned',nullable:false},
      {name:'state',type:'varchar(16)',nullable:false}
    ]),
    createTable('knowledge_generation_checks','knowledge_generation_checks',`CREATE TABLE knowledge_generation_checks (
      kb_id CHAR(36) NOT NULL PRIMARY KEY,generation CHAR(36) NOT NULL,through_document CHAR(36) NULL,
      sampled INT UNSIGNED NOT NULL DEFAULT 0,status VARCHAR(16) NOT NULL,error_code VARCHAR(64) NULL,affected_document CHAR(36) NULL,
      next_at DATETIME(3) NOT NULL,last_checked_at DATETIME(3) NULL,lease_token CHAR(36) NULL,lease_until DATETIME(3) NULL,
      KEY ix_knowledge_gen_check(next_at,lease_until)
    ) CHARACTER SET utf8mb4`,[
      {name:'kb_id',type:'char(36)',nullable:false},{name:'generation',type:'char(36)',nullable:false},
      {name:'through_document',type:'char(36)',nullable:true},{name:'sampled',type:'int unsigned',nullable:false},
      {name:'status',type:'varchar(16)',nullable:false},{name:'error_code',type:'varchar(64)',nullable:true},
      {name:'affected_document',type:'char(36)',nullable:true},{name:'next_at',type:'datetime(3)',nullable:false},
      {name:'last_checked_at',type:'datetime(3)',nullable:true},{name:'lease_token',type:'char(36)',nullable:true},
      {name:'lease_until',type:'datetime(3)',nullable:true}
    ])
  ]
},{
  version:13,name:'knowledge_fulltext_ngram',maintenance:true,steps:[{
    id:ngramName,sql:'ALTER TABLE knowledge_chunks ADD FULLTEXT INDEX '+ngramName+' (text_body) WITH PARSER ngram, ALGORITHM=INPLACE, LOCK=SHARED',
    verification:'InnoDB FULLTEXT(text_body) WITH PARSER ngram',reconcilable:true,
    async inspect(connection){if(!(connection instanceof MysqlMigrationConnection))throw new Error('MySQL connection required');return ngramState(connection);}
  },
    createTable('knowledge_insight_results','knowledge_insight_results',`CREATE TABLE knowledge_insight_results (
      task_id CHAR(36) NOT NULL PRIMARY KEY,meeting_id CHAR(36) NOT NULL,actor_id CHAR(36) NOT NULL,
      draft_json JSON NOT NULL,sources_json JSON NOT NULL,
      KEY ix_private_insight_meeting(meeting_id,actor_id)
    ) CHARACTER SET utf8mb4`,[
      {name:'task_id',type:'char(36)',nullable:false},{name:'meeting_id',type:'char(36)',nullable:false},
      {name:'actor_id',type:'char(36)',nullable:false},{name:'draft_json',type:'json',nullable:false},
      {name:'sources_json',type:'json',nullable:false}
    ]),
    createTable('knowledge_insight_documents','knowledge_insight_documents',`CREATE TABLE knowledge_insight_documents (
      task_id CHAR(36) NOT NULL,document_id CHAR(36) NOT NULL,PRIMARY KEY(task_id,document_id),
      KEY ix_private_insight_source(document_id,task_id)
    ) CHARACTER SET utf8mb4`,[
      {name:'task_id',type:'char(36)',nullable:false},{name:'document_id',type:'char(36)',nullable:false}
    ]),
    createTable('knowledge_insight_confirmations','knowledge_insight_confirmations',`CREATE TABLE knowledge_insight_confirmations (
      command_id CHAR(36) NOT NULL PRIMARY KEY,task_id CHAR(36) NOT NULL,item_index INT UNSIGNED NOT NULL,payload_json JSON NOT NULL,
      UNIQUE KEY uq_knowledge_insight_item(task_id,item_index)
    ) CHARACTER SET utf8mb4`,[
      {name:'command_id',type:'char(36)',nullable:false},{name:'task_id',type:'char(36)',nullable:false},
      {name:'item_index',type:'int unsigned',nullable:false},{name:'payload_json',type:'json',nullable:false}
    ])
  ]
},{
  version:14,name:'admin_role_bindings',steps:[
    createTable('admin_roles','admin_roles',`CREATE TABLE admin_roles (
      role_id CHAR(36) NOT NULL PRIMARY KEY,scope_type VARCHAR(16) NOT NULL,tenant_id VARCHAR(64) NOT NULL,
      name VARCHAR(100) NOT NULL,row_version BIGINT UNSIGNED NOT NULL DEFAULT 1,grants_json JSON NOT NULL,
      created_by CHAR(36) NOT NULL,created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      UNIQUE KEY uq_admin_role_name(scope_type,tenant_id,name)
    ) CHARACTER SET utf8mb4`,[
      {name:'role_id',type:'char(36)',nullable:false},{name:'scope_type',type:'varchar(16)',nullable:false},
      {name:'tenant_id',type:'varchar(64)',nullable:false},{name:'name',type:'varchar(100)',nullable:false},
      {name:'row_version',type:'bigint unsigned',nullable:false},{name:'grants_json',type:'json',nullable:false},
      {name:'created_by',type:'char(36)',nullable:false},{name:'created_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('admin_user_roles','admin_user_roles',`CREATE TABLE admin_user_roles (
      role_id CHAR(36) NOT NULL,user_id CHAR(36) NOT NULL,tenant_id VARCHAR(64) NOT NULL,assigned_by CHAR(36) NOT NULL,
      assigned_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY(role_id,user_id),KEY ix_admin_user_role(user_id,role_id)
    ) CHARACTER SET utf8mb4`,[
      {name:'role_id',type:'char(36)',nullable:false},{name:'user_id',type:'char(36)',nullable:false},
      {name:'tenant_id',type:'varchar(64)',nullable:false},{name:'assigned_by',type:'char(36)',nullable:false},
      {name:'assigned_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('admin_role_projections','admin_role_projections',`CREATE TABLE admin_role_projections (
      grant_id CHAR(36) NOT NULL PRIMARY KEY,role_id CHAR(36) NOT NULL,user_id CHAR(36) NOT NULL,
      KEY ix_admin_role_projection(role_id,user_id)
    ) CHARACTER SET utf8mb4`,[
      {name:'grant_id',type:'char(36)',nullable:false},{name:'role_id',type:'char(36)',nullable:false},
      {name:'user_id',type:'char(36)',nullable:false}
    ])
  ]
},{
  version:15,name:'admin_role_deadlines',steps:[
    createTable('admin_role_deadlines','admin_role_deadlines',`CREATE TABLE admin_role_deadlines (
      role_id CHAR(36) NOT NULL,user_id CHAR(36) NOT NULL,expires_at DATETIME(3) NOT NULL,
      PRIMARY KEY(role_id,user_id),KEY ix_role_deadline(expires_at,role_id,user_id),KEY ix_role_deadline_user(user_id,expires_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'role_id',type:'char(36)',nullable:false},{name:'user_id',type:'char(36)',nullable:false},
      {name:'expires_at',type:'datetime(3)',nullable:false}
    ])
  ]
},{
  version:16,name:'resumable_encryption_key_rotation',steps:[
    createTable('encryption_key_rotations','encryption_key_rotations',`CREATE TABLE encryption_key_rotations (
      profile_id VARCHAR(64) NOT NULL PRIMARY KEY,rotation_id CHAR(36) NOT NULL,source_release_id CHAR(36) NOT NULL,
      from_key_id VARCHAR(64) NOT NULL,from_fingerprint CHAR(64) NOT NULL,
      to_profile_id VARCHAR(64) NOT NULL,to_key_id VARCHAR(64) NOT NULL,to_fingerprint CHAR(64) NOT NULL,
      status VARCHAR(16) NOT NULL,cursor_secret_id CHAR(36) NULL,cursor_secret_version INT NULL,
      rewrapped_count BIGINT UNSIGNED NOT NULL DEFAULT 0,last_error_code VARCHAR(64) NULL,started_by CHAR(36) NOT NULL,
      started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),completed_at DATETIME(3) NULL,
      UNIQUE KEY uq_encryption_rotation(rotation_id),UNIQUE KEY uq_encryption_destination(to_profile_id),
      KEY ix_encryption_rotation_status(status,started_at,rotation_id)
    ) CHARACTER SET utf8mb4`,[
      {name:'profile_id',type:'varchar(64)',nullable:false},{name:'rotation_id',type:'char(36)',nullable:false},
      {name:'source_release_id',type:'char(36)',nullable:false},{name:'last_error_code',type:'varchar(64)',nullable:true},
      {name:'from_key_id',type:'varchar(64)',nullable:false},{name:'from_fingerprint',type:'char(64)',nullable:false},
      {name:'to_profile_id',type:'varchar(64)',nullable:false},{name:'to_key_id',type:'varchar(64)',nullable:false},{name:'to_fingerprint',type:'char(64)',nullable:false},
      {name:'status',type:'varchar(16)',nullable:false},{name:'cursor_secret_id',type:'char(36)',nullable:true},
      {name:'cursor_secret_version',type:'int',nullable:true},{name:'rewrapped_count',type:'bigint unsigned',nullable:false},
      {name:'started_by',type:'char(36)',nullable:false},{name:'started_at',type:'datetime(3)',nullable:false},
      {name:'completed_at',type:'datetime(3)',nullable:true}
    ]),
    {id:'encrypted_secrets_rewrap_cursor',sql:`ALTER TABLE encrypted_secrets ADD INDEX ${rewrapIndex}
      (encryption_profile_id,secret_id,secret_version), ALGORITHM=INPLACE, LOCK=NONE`,
    verification:'visible, nonunique covering scope and composite cursor',reconcilable:true,async inspect(connection){
      if(!(connection instanceof MysqlMigrationConnection))throw new Error('MySQL connection required');
      return extraIndexState(connection,'encrypted_secrets',rewrapIndex,rewrapColumns);
    }}
  ]
},{
  version:17,name:'provider_credential_candidates',steps:[
    createTable('provider_credential_candidates','provider_credential_candidates',`CREATE TABLE provider_credential_candidates (
      candidate_id CHAR(36) NOT NULL PRIMARY KEY,config_key VARCHAR(128) NOT NULL,secret_id CHAR(36) NOT NULL,secret_version INT NOT NULL,
      target_origin VARCHAR(255) NOT NULL,
      created_by CHAR(36) NOT NULL,state VARCHAR(16) NOT NULL,base_release_id CHAR(36) NOT NULL,
      tested_release_id CHAR(36) NULL,probe_id CHAR(36) NULL,last_probe_at DATETIME(3) NULL,
      UNIQUE KEY uq_credential_candidate_version(secret_id,secret_version),KEY ix_credential_candidate_key(config_key,state)
    ) CHARACTER SET utf8mb4`,[
      {name:'candidate_id',type:'char(36)',nullable:false},{name:'config_key',type:'varchar(128)',nullable:false},
      {name:'secret_id',type:'char(36)',nullable:false},{name:'secret_version',type:'int',nullable:false},
      {name:'target_origin',type:'varchar(255)',nullable:false},
      {name:'created_by',type:'char(36)',nullable:false},{name:'state',type:'varchar(16)',nullable:false},
      {name:'base_release_id',type:'char(36)',nullable:false},{name:'tested_release_id',type:'char(36)',nullable:true},
      {name:'probe_id',type:'char(36)',nullable:true},{name:'last_probe_at',type:'datetime(3)',nullable:true}
    ])
  ]
},{
  version:18,name:'budget_reconciliation',steps:[
    createTable('budget_tenant_controls','budget_tenant_controls',`CREATE TABLE budget_tenant_controls (
      tenant_id VARCHAR(64) NOT NULL PRIMARY KEY
    ) CHARACTER SET utf8mb4`,[{name:'tenant_id',type:'varchar(64)',nullable:false}]),
    createTable('budget_limit_versions','budget_limit_versions',`CREATE TABLE budget_limit_versions (
      tenant_id VARCHAR(64) NOT NULL,period_start DATE NOT NULL,row_version BIGINT UNSIGNED NOT NULL,
      PRIMARY KEY(tenant_id,period_start)
    ) CHARACTER SET utf8mb4`,[
      {name:'tenant_id',type:'varchar(64)',nullable:false},{name:'period_start',type:'date',nullable:false},
      {name:'row_version',type:'bigint unsigned',nullable:false}
    ]),
    createTable('budget_dispatch','budget_dispatch',`CREATE TABLE budget_dispatch (
      reservation_id CHAR(36) NOT NULL PRIMARY KEY,provider VARCHAR(64) NOT NULL,model VARCHAR(128) NOT NULL,
      provider_request_id VARCHAR(128) NULL,dispatched_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    ) CHARACTER SET utf8mb4`,[
      {name:'reservation_id',type:'char(36)',nullable:false},{name:'provider',type:'varchar(64)',nullable:false},
      {name:'model',type:'varchar(128)',nullable:false},{name:'provider_request_id',type:'varchar(128)',nullable:true},
      {name:'dispatched_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('budget_review_evidence','budget_review_evidence',`CREATE TABLE budget_review_evidence (
      reservation_id CHAR(36) NOT NULL PRIMARY KEY,tenant_id VARCHAR(64) NOT NULL,actor_id CHAR(36) NOT NULL,
      provider VARCHAR(64) NOT NULL,model VARCHAR(128) NOT NULL,receipt_hash CHAR(64) NOT NULL UNIQUE,
      outcome VARCHAR(16) NOT NULL,status VARCHAR(16) NOT NULL,amount_micros BIGINT UNSIGNED NOT NULL,
      input_units BIGINT UNSIGNED NOT NULL,output_units BIGINT UNSIGNED NOT NULL,disputed_micros BIGINT UNSIGNED NOT NULL DEFAULT 0,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),applied_at DATETIME(3) NULL,
      KEY ix_budget_evidence_queue(status,created_at,reservation_id),KEY ix_budget_evidence_tenant(tenant_id,status,created_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'reservation_id',type:'char(36)',nullable:false},{name:'tenant_id',type:'varchar(64)',nullable:false},
      {name:'actor_id',type:'char(36)',nullable:false},{name:'provider',type:'varchar(64)',nullable:false},
      {name:'model',type:'varchar(128)',nullable:false},{name:'receipt_hash',type:'char(64)',nullable:false},
      {name:'outcome',type:'varchar(16)',nullable:false},{name:'status',type:'varchar(16)',nullable:false},
      {name:'amount_micros',type:'bigint unsigned',nullable:false},{name:'input_units',type:'bigint unsigned',nullable:false},
      {name:'output_units',type:'bigint unsigned',nullable:false},{name:'created_at',type:'datetime(3)',nullable:false},
      {name:'disputed_micros',type:'bigint unsigned',nullable:false},
      {name:'applied_at',type:'datetime(3)',nullable:true}
    ]),
    {id:'budget_expiration_index',sql:`ALTER TABLE budget_reservations ADD INDEX ${reservationExpiryIndex}
      (status,expires_at,reservation_id), ALGORITHM=INPLACE, LOCK=NONE`,verification:'visible reservation expiry index',reconcilable:true,
    async inspect(connection){
      if(!(connection instanceof MysqlMigrationConnection))throw new Error('MySQL connection required');
      return extraIndexState(connection,'budget_reservations',reservationExpiryIndex,expirationColumns);
    }}
  ]
},{
  version:19,name:'immutable_budget_corrections',steps:[
    createTable('budget_receipt_claims','budget_receipt_claims',`CREATE TABLE budget_receipt_claims (
      receipt_hash CHAR(64) NOT NULL PRIMARY KEY,tenant_id VARCHAR(64) NOT NULL,reservation_id CHAR(36) NOT NULL,
      purpose VARCHAR(16) NOT NULL
    ) CHARACTER SET utf8mb4`,[
      {name:'receipt_hash',type:'char(64)',nullable:false},{name:'tenant_id',type:'varchar(64)',nullable:false},
      {name:'reservation_id',type:'char(36)',nullable:false},{name:'purpose',type:'varchar(16)',nullable:false}
    ]),
    createTable('budget_corrections','budget_corrections',`CREATE TABLE budget_corrections (
      correction_id CHAR(36) NOT NULL PRIMARY KEY,reservation_id CHAR(36) NOT NULL UNIQUE,tenant_id VARCHAR(64) NOT NULL,
      actor_id CHAR(36) NOT NULL,receipt_hash CHAR(64) NOT NULL,reason VARCHAR(32) NOT NULL,prior_state VARCHAR(16) NOT NULL,
      prior_held_micros BIGINT UNSIGNED NOT NULL,previous_micros BIGINT UNSIGNED NOT NULL,corrected_micros BIGINT UNSIGNED NOT NULL,
      budget_date DATE NOT NULL,created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY ix_budget_correction_period(tenant_id,budget_date),KEY ix_budget_correction_created(tenant_id,created_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'correction_id',type:'char(36)',nullable:false},{name:'reservation_id',type:'char(36)',nullable:false},
      {name:'tenant_id',type:'varchar(64)',nullable:false},{name:'actor_id',type:'char(36)',nullable:false},
      {name:'receipt_hash',type:'char(64)',nullable:false},{name:'reason',type:'varchar(32)',nullable:false},
      {name:'prior_state',type:'varchar(16)',nullable:false},{name:'prior_held_micros',type:'bigint unsigned',nullable:false},
      {name:'previous_micros',type:'bigint unsigned',nullable:false},{name:'corrected_micros',type:'bigint unsigned',nullable:false},
      {name:'budget_date',type:'date',nullable:false},{name:'created_at',type:'datetime(3)',nullable:false}
    ]),
    {id:'budget_usage_reservation_index',sql:`ALTER TABLE usage_ledger ADD INDEX ${usageReservationIndex}
      (tenant_id,reservation_id), ALGORITHM=INPLACE, LOCK=NONE`,verification:'visible tenant and reservation usage lookup',reconcilable:true,
    async inspect(connection){
      if(!(connection instanceof MysqlMigrationConnection))throw new Error('MySQL connection required');
      return extraIndexState(connection,'usage_ledger',usageReservationIndex,usageReservationColumns);
    }}
  ]
},{
  version:20,name:'provider_audit_metering',steps:[
    createTable('budget_audit_probes','budget_audit_probes',`CREATE TABLE budget_audit_probes (
      reservation_id CHAR(36) NOT NULL PRIMARY KEY,tenant_id VARCHAR(64) NOT NULL,workspace_id VARCHAR(128) NOT NULL,
      status VARCHAR(16) NOT NULL,attempts INT NOT NULL DEFAULT 0,next_attempt_at DATETIME(3) NOT NULL,
      lease_token CHAR(36) NULL,lease_until DATETIME(3) NULL,provider_request_id VARCHAR(128) NULL,
      input_units BIGINT UNSIGNED NULL,output_units BIGINT UNSIGNED NULL,observed_at DATETIME(3) NULL,
      KEY ix_budget_probe_queue(status,workspace_id,next_attempt_at,reservation_id)
    ) CHARACTER SET utf8mb4`,[
      {name:'reservation_id',type:'char(36)',nullable:false},{name:'tenant_id',type:'varchar(64)',nullable:false},
      {name:'workspace_id',type:'varchar(128)',nullable:false},{name:'status',type:'varchar(16)',nullable:false},
      {name:'attempts',type:'int',nullable:false},{name:'next_attempt_at',type:'datetime(3)',nullable:false},
      {name:'lease_token',type:'char(36)',nullable:true},{name:'lease_until',type:'datetime(3)',nullable:true},
      {name:'provider_request_id',type:'varchar(128)',nullable:true},{name:'input_units',type:'bigint unsigned',nullable:true},
      {name:'output_units',type:'bigint unsigned',nullable:true},{name:'observed_at',type:'datetime(3)',nullable:true}
    ])
  ]
},{
  version:21,name:'meeting_sync_projections',steps:[
    createTable('meeting_batch_receipts','meeting_batch_receipts',`CREATE TABLE meeting_batch_receipts (
      meeting_id CHAR(36) NOT NULL,batch_id CHAR(36) NOT NULL,request_hash CHAR(64) NOT NULL,acks_json JSON NOT NULL,
      committed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),PRIMARY KEY(meeting_id,batch_id)
    ) CHARACTER SET utf8mb4`,[
      {name:'meeting_id',type:'char(36)',nullable:false},{name:'batch_id',type:'char(36)',nullable:false},
      {name:'request_hash',type:'char(64)',nullable:false},{name:'acks_json',type:'json',nullable:false},
      {name:'committed_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('meeting_transcript_ready','meeting_transcript_ready',`CREATE TABLE meeting_transcript_ready (
      meeting_id CHAR(36) NOT NULL PRIMARY KEY
    ) CHARACTER SET utf8mb4`,[{name:'meeting_id',type:'char(36)',nullable:false}]),
    createTable('meeting_transcript_segments','meeting_transcript_segments',`CREATE TABLE meeting_transcript_segments (
      meeting_id CHAR(36) NOT NULL,segment_key VARBINARY(512) NOT NULL,revision BIGINT UNSIGNED NOT NULL,
      event_seq BIGINT UNSIGNED NOT NULL,PRIMARY KEY(meeting_id,segment_key)
    ) CHARACTER SET utf8mb4`,[
      {name:'meeting_id',type:'char(36)',nullable:false},{name:'segment_key',type:'varbinary(512)',nullable:false},
      {name:'revision',type:'bigint unsigned',nullable:false},{name:'event_seq',type:'bigint unsigned',nullable:false}
    ])
  ]
},{
  version:22,name:'shared_asr_tickets',steps:[
    createTable('asr_ticket_gate','asr_ticket_gate',`CREATE TABLE asr_ticket_gate (
      gate_id TINYINT UNSIGNED NOT NULL PRIMARY KEY
    ) CHARACTER SET utf8mb4`,[{name:'gate_id',type:'tinyint unsigned',nullable:false}]),
    createTable('asr_tickets','asr_tickets',`CREATE TABLE asr_tickets (
      ticket_hash BINARY(32) NOT NULL PRIMARY KEY,session_id CHAR(36) NOT NULL,user_id CHAR(36) NOT NULL,tenant_id VARCHAR(64) NOT NULL,
      meeting_id CHAR(36) NOT NULL,stream_id CHAR(36) NOT NULL,track_id VARCHAR(16) NOT NULL,capture_epoch INT UNSIGNED NOT NULL,
      meeting_generation BIGINT UNSIGNED NOT NULL,profile_hash BINARY(32) NOT NULL,expires_at DATETIME(3) NOT NULL,
      KEY ix_asr_ticket_expiry(expires_at,ticket_hash)
    ) CHARACTER SET utf8mb4`,[
      {name:'ticket_hash',type:'binary(32)',nullable:false},{name:'session_id',type:'char(36)',nullable:false},
      {name:'user_id',type:'char(36)',nullable:false},{name:'tenant_id',type:'varchar(64)',nullable:false},
      {name:'meeting_id',type:'char(36)',nullable:false},{name:'stream_id',type:'char(36)',nullable:false},
      {name:'track_id',type:'varchar(16)',nullable:false},{name:'capture_epoch',type:'int unsigned',nullable:false},
      {name:'meeting_generation',type:'bigint unsigned',nullable:false},{name:'profile_hash',type:'binary(32)',nullable:false},
      {name:'expires_at',type:'datetime(3)',nullable:false}
    ])
  ]
},{
  version:23,name:'shared_login_limits',steps:[
    createTable('login_rate_buckets','login_rate_buckets',`CREATE TABLE login_rate_buckets (
      bucket_hash BINARY(32) NOT NULL PRIMARY KEY,pending_json JSON NOT NULL,expires_at DATETIME(3) NOT NULL,
      KEY ix_login_bucket_expiry(expires_at,bucket_hash)
    ) CHARACTER SET utf8mb4`,[
      {name:'bucket_hash',type:'binary(32)',nullable:false},{name:'pending_json',type:'json',nullable:false},
      {name:'expires_at',type:'datetime(3)',nullable:false}
    ])
  ]
},{
  version:24,name:'managed_auth_devices',steps:[
    createTable('auth_devices','auth_devices',`CREATE TABLE auth_devices (
      device_id CHAR(36) NOT NULL PRIMARY KEY,user_id CHAR(36) NOT NULL,client_kind VARCHAR(16) NOT NULL,
      created_at DATETIME(3) NOT NULL,renewed_at DATETIME(3) NOT NULL,expires_at DATETIME(3) NOT NULL,revoked_at DATETIME(3) NULL,
      KEY ix_auth_device_user(user_id,revoked_at,expires_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'device_id',type:'char(36)',nullable:false},{name:'user_id',type:'char(36)',nullable:false},
      {name:'client_kind',type:'varchar(16)',nullable:false},{name:'created_at',type:'datetime(3)',nullable:false},
      {name:'renewed_at',type:'datetime(3)',nullable:false},{name:'expires_at',type:'datetime(3)',nullable:false},
      {name:'revoked_at',type:'datetime(3)',nullable:true}
    ]),
    createTable('auth_device_access','auth_device_access',`CREATE TABLE auth_device_access (
      session_id CHAR(36) NOT NULL PRIMARY KEY,device_id CHAR(36) NOT NULL,KEY ix_auth_access_device(device_id,session_id)
    ) CHARACTER SET utf8mb4`,[{name:'session_id',type:'char(36)',nullable:false},{name:'device_id',type:'char(36)',nullable:false}])
  ]
},{
  version:25,name:'scoped_config_heads',steps:[
    createTable('scoped_config_heads','scoped_config_heads',`CREATE TABLE scoped_config_heads (
      scope_type VARCHAR(16) NOT NULL,scope_id VARCHAR(64) NOT NULL,release_id CHAR(36) NULL,PRIMARY KEY(scope_type,scope_id)
    ) CHARACTER SET utf8mb4`,[
      {name:'scope_type',type:'varchar(16)',nullable:false},{name:'scope_id',type:'varchar(64)',nullable:false},
      {name:'release_id',type:'char(36)',nullable:true}
    ])
  ]
},{
  version:26,name:'credential_cache_invalidation',steps:[
    createTable('credential_cache_epoch','credential_cache_epoch',`CREATE TABLE credential_cache_epoch (
      epoch_id TINYINT UNSIGNED NOT NULL PRIMARY KEY,epoch BIGINT UNSIGNED NOT NULL
    ) CHARACTER SET utf8mb4`,[
      {name:'epoch_id',type:'tinyint unsigned',nullable:false},{name:'epoch',type:'bigint unsigned',nullable:false}
    ])
  ]
},{
  version:27,name:'capability_approval_and_execution',steps:[
    createTable('capability_executions','capability_executions',`CREATE TABLE capability_executions (
      execution_id CHAR(36) NOT NULL PRIMARY KEY,meeting_id CHAR(36) NOT NULL,tenant_id VARCHAR(64) NOT NULL,
      actor_id CHAR(36) NOT NULL,device_id CHAR(36) NOT NULL,task_id CHAR(36) NOT NULL,lease_owner_id CHAR(36) NOT NULL,lease_epoch BIGINT UNSIGNED NOT NULL,
      tool_name VARCHAR(160) NOT NULL,release_hash CHAR(64) NOT NULL,schema_hash CHAR(64) NOT NULL,action_digest CHAR(64) NOT NULL,
      input_json JSON NULL,impact_json JSON NOT NULL,state VARCHAR(24) NOT NULL,expires_at DATETIME(3) NOT NULL,
      work_token CHAR(36) NULL,work_until DATETIME(3) NULL,result_json JSON NULL,reason_code VARCHAR(64) NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      KEY ix_capability_owner(meeting_id,actor_id,state),KEY ix_capability_history(meeting_id,actor_id,created_at,execution_id),
      KEY ix_capability_expiry(state,expires_at),KEY ix_capability_work(state,work_until)
    ) CHARACTER SET utf8mb4`,[
      {name:'execution_id',type:'char(36)',nullable:false},{name:'meeting_id',type:'char(36)',nullable:false},
      {name:'tenant_id',type:'varchar(64)',nullable:false},{name:'actor_id',type:'char(36)',nullable:false},{name:'device_id',type:'char(36)',nullable:false},
      {name:'task_id',type:'char(36)',nullable:false},{name:'lease_owner_id',type:'char(36)',nullable:false},
      {name:'lease_epoch',type:'bigint unsigned',nullable:false},{name:'tool_name',type:'varchar(160)',nullable:false},
      {name:'release_hash',type:'char(64)',nullable:false},{name:'schema_hash',type:'char(64)',nullable:false},
      {name:'action_digest',type:'char(64)',nullable:false},{name:'input_json',type:'json',nullable:true},
      {name:'impact_json',type:'json',nullable:false},{name:'state',type:'varchar(24)',nullable:false},
      {name:'expires_at',type:'datetime(3)',nullable:false},{name:'work_token',type:'char(36)',nullable:true},
      {name:'work_until',type:'datetime(3)',nullable:true},{name:'result_json',type:'json',nullable:true},
      {name:'reason_code',type:'varchar(64)',nullable:true},
      {name:'created_at',type:'datetime(3)',nullable:false},{name:'updated_at',type:'datetime(3)',nullable:false}
    ])
  ]
},{
  version:28,name:'remote_mcp_catalog',steps:[
    createTable('mcp_catalog_heads','mcp_catalog_heads',`CREATE TABLE mcp_catalog_heads (
      server_id VARCHAR(48) NOT NULL PRIMARY KEY,settings_hash CHAR(64) NOT NULL,catalog_hash CHAR(64) NOT NULL,
      epoch_id CHAR(36) NOT NULL,tools_json JSON NOT NULL,observed_at DATETIME(3) NOT NULL
    ) CHARACTER SET utf8mb4`,[
      {name:'server_id',type:'varchar(48)',nullable:false},{name:'settings_hash',type:'char(64)',nullable:false},
      {name:'catalog_hash',type:'char(64)',nullable:false},{name:'epoch_id',type:'char(36)',nullable:false},
      {name:'tools_json',type:'json',nullable:false},{name:'observed_at',type:'datetime(3)',nullable:false}
    ])
  ]
},{
  version:29,name:'skill_package_releases',steps:[
    createTable('skill_packages','skill_packages',`CREATE TABLE skill_packages (
      skill_id VARCHAR(48) NOT NULL PRIMARY KEY,active_version VARCHAR(32) NULL,tenant_ids_json JSON NOT NULL,
      revision BIGINT UNSIGNED NOT NULL DEFAULT 0,access_revision BIGINT UNSIGNED NOT NULL DEFAULT 0,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
    ) CHARACTER SET utf8mb4`,[
      {name:'skill_id',type:'varchar(48)',nullable:false},{name:'active_version',type:'varchar(32)',nullable:true},
      {name:'tenant_ids_json',type:'json',nullable:false},{name:'revision',type:'bigint unsigned',nullable:false},
      {name:'access_revision',type:'bigint unsigned',nullable:false},
      {name:'updated_at',type:'datetime(3)',nullable:false}
    ]),
    createTable('skill_package_versions','skill_package_versions',`CREATE TABLE skill_package_versions (
      skill_id VARCHAR(48) NOT NULL,version VARCHAR(32) NOT NULL,package_hash CHAR(64) NOT NULL,archive_hash CHAR(64) NOT NULL,
      object_store_id VARCHAR(64) NOT NULL,object_key VARCHAR(192) NOT NULL,archive_size INT UNSIGNED NOT NULL,index_json JSON NOT NULL,
      state VARCHAR(16) NOT NULL,created_by CHAR(36) NOT NULL,created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY(skill_id,version),KEY ix_skill_state(state,created_at)
    ) CHARACTER SET utf8mb4`,[
      {name:'skill_id',type:'varchar(48)',nullable:false},{name:'version',type:'varchar(32)',nullable:false},
      {name:'package_hash',type:'char(64)',nullable:false},{name:'archive_hash',type:'char(64)',nullable:false},
      {name:'object_store_id',type:'varchar(64)',nullable:false},{name:'object_key',type:'varchar(192)',nullable:false},
      {name:'archive_size',type:'int unsigned',nullable:false},{name:'index_json',type:'json',nullable:false},
      {name:'state',type:'varchar(16)',nullable:false},{name:'created_by',type:'char(36)',nullable:false},
      {name:'created_at',type:'datetime(3)',nullable:false}
    ])
  ]
}];

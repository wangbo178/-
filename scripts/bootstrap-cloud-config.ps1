$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$recordPath = Join-Path $root 'config/cloud-resources.dev.json'
if (-not (Test-Path -LiteralPath $recordPath -PathType Leaf)) {
  throw 'Local cloud configuration is missing. Copy config/cloud-resources.example.json to config/cloud-resources.dev.json and fill in your approved development resources.'
}
$record = Get-Content -LiteralPath $recordPath -Raw | ConvertFrom-Json
foreach ($name in @('DB_HOST','DB_NAME','DB_USER','DB_PASSWORD','DB_PORT','DB_TLS_MODE','DB_TLS_CA','CONFIG_RSA_PRIVATE_KEYRING_B64')) {
  $value = [Environment]::GetEnvironmentVariable($name, 'User')
  if ($value) { [Environment]::SetEnvironmentVariable($name, $value, 'Process') }
}
$secrets = @{}
try {
  foreach ($service in @('bailian','dashvector')) {
    $secure = ConvertTo-SecureString ((Get-Content -LiteralPath $record.$service.localCredentialFile -Raw).Trim())
    try { $secrets["$service.apiKey"] = [Net.NetworkCredential]::new('', $secure).Password }
    finally { $secure.Dispose() }
  }
  $values = @{
    'server.host'='127.0.0.1'; 'server.port'=3210
    'bailian.region'=$record.bailian.region; 'bailian.workspaceId'=$record.bailian.workspaceId
    'bailian.baseUrl'=$record.bailian.baseUrl; 'bailian.nativeBaseUrl'=$record.bailian.nativeBaseUrl
    'models.chat'=$record.bailian.chat.model; 'models.embedding'=$record.bailian.embedding.model
    'models.embeddingDimensions'=$record.bailian.embedding.dimensions
    'models.rerank'=$record.bailian.rerank.model; 'models.asr'=$record.bailian.asr.model
    'models.chatUpcomingOfflineAt'='2027-03-01 10:00:00'
    'asr.audioCallVerified'=$false
    'dashvector.region'=$record.dashvector.region
    'dashvector.endpoint'=('https://'+$record.dashvector.endpoint)
    'dashvector.collection'=$record.dashvector.collection; 'dashvector.dimensions'=$record.dashvector.dimensions
    'dashvector.metric'=$record.dashvector.metric
    'oss.region'=$record.oss.region; 'oss.bucket'=$record.oss.bucket
    'oss.endpoint'=('https://'+$record.oss.endpoint)
    'oss.authMode'='ecs-ram-role'; 'oss.runtimeRoleArn'=$record.oss.runtimeRoleArn
    'oss.runtimeIdentityReady'=$false; 'oss.objectIoVerified'=$false
  }
  # 资源记录仅用于首次导入；运行服务只读取数据库。已有SYSTEM快照时拒绝覆盖。
  $payload = @{keyId='dev-rsa-v1'; values=$values; secrets=$secrets} | ConvertTo-Json -Depth 10 -Compress
  Push-Location $root
  try {
    $payload | npx tsx scripts/bootstrap-cloud-config.ts
    if ($LASTEXITCODE -ne 0) { throw 'Cloud config initialization failed; existing config was not overwritten.' }
  } finally { Pop-Location }
} finally {
  $secrets.Clear(); $payload=$null; $secure=$null
}

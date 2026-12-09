param(
  [Parameter(Mandatory=$true)][string]$DatabaseHost,
  [Parameter(Mandatory=$true)][string]$DatabaseName,
  [Parameter(Mandatory=$true)][string]$DatabaseUser,
  [int]$DatabasePort = 3306,
  [ValidateSet('verify','disabled')][string]$TlsMode = 'verify'
)
$ErrorActionPreference = 'Stop'
# 仅保存数据库连接和加密私钥。云服务配置应由服务端写入数据库。
$settings = @{
  DB_HOST=$DatabaseHost; DB_NAME=$DatabaseName; DB_USER=$DatabaseUser
  DB_PORT=[string]$DatabasePort; DB_TLS_MODE=$TlsMode
}
foreach ($name in $settings.Keys) {
  $existing = [Environment]::GetEnvironmentVariable($name, 'User')
  if ($existing -and $existing -ne $settings[$name]) {
    throw "Existing user environment variable conflicts: $name"
  }
}
$password = Read-Host 'Database password' -AsSecureString
try {
  $settings.DB_PASSWORD = [Net.NetworkCredential]::new('', $password).Password
  if (-not $settings.DB_PASSWORD) { throw 'Database password is empty' }
  $keyring = [Environment]::GetEnvironmentVariable('CONFIG_RSA_PRIVATE_KEYRING_B64', 'User')
  if (-not $keyring) {
    $rsa = [Security.Cryptography.RSA]::Create(3072)
    try {
      $json = @{ 'dev-rsa-v1' = $rsa.ExportPkcs8PrivateKeyPem() } | ConvertTo-Json -Compress
      $keyring = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
    } finally { $rsa.Dispose(); $json = $null }
    [Environment]::SetEnvironmentVariable('CONFIG_RSA_PRIVATE_KEYRING_B64', $keyring, 'User')
  }
  foreach ($name in $settings.Keys) {
    [Environment]::SetEnvironmentVariable($name, $settings[$name], 'User')
  }
  Write-Output 'Saved database environment variables and RSA keyring for current Windows user. Reopen terminal to load them. No database changes performed.'
} finally {
  $settings.DB_PASSWORD = $null
  $password.Dispose()
  $keyring = $null
}

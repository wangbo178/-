$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
foreach ($name in @('DB_HOST','DB_NAME','DB_USER','DB_PASSWORD','DB_PORT','DB_TLS_MODE','DB_TLS_CA')) {
  $value = [Environment]::GetEnvironmentVariable($name, 'User')
  if ($value) { [Environment]::SetEnvironmentVariable($name, $value, 'Process') }
}
$email = Read-Host '管理员邮箱'
$tenantId = Read-Host '初始租户ID'
$auditDelegation = (Read-Host '是否由该管理员负责审计查看和导出授权 [y/N]') -eq 'y'
$keyDelegation = (Read-Host '是否由该管理员负责加密密钥状态及轮换授权 [y/N]') -eq 'y'
$providerDelegation = (Read-Host '是否由该管理员负责供应商凭据版本授权 [y/N]') -eq 'y'
$budgetDelegation = (Read-Host '是否由该管理员负责预算、费用对账与导出授权 [y/N]') -eq 'y'
$deviceDelegation = (Read-Host '是否由该管理员负责查看及撤销其他账号的设备登录 [y/N]') -eq 'y'
$toolDelegation = (Read-Host '是否允许该管理员为初始租户委派会议工具执行权限 [y/N]') -eq 'y'
$securePassword = Read-Host '设置至少12位管理员密码' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
try {
  $plainPassword = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  $payload = @{ email = $email; tenantId = $tenantId; password = $plainPassword; auditDelegation = $auditDelegation; keyDelegation = $keyDelegation; providerDelegation = $providerDelegation; budgetDelegation = $budgetDelegation; deviceDelegation = $deviceDelegation; toolDelegation = $toolDelegation } | ConvertTo-Json -Compress
  Push-Location $root
  try {
    $payload | npx tsx scripts/bootstrap-admin.ts --confirm-bootstrap-admin
    if ($LASTEXITCODE -ne 0) { throw '管理员初始化未完成。' }
  } finally { Pop-Location }
} finally {
  if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
  $plainPassword = $null; $payload = $null; $securePassword.Dispose()
}

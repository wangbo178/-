export const adminAccess={
  mcp:['admin.console.enter','extension.manage'],
  mcpWrite:['admin.console.enter','extension.manage','config.read','config.publish'],
  skills:['admin.console.enter','extension.manage'],
  skillsWrite:['admin.console.enter','extension.manage','config.read','config.publish'],
  overview:['admin.console.enter'],
  access:['admin.console.enter','admin.roles.manage'],
  config:['admin.console.enter','config.read'],
  configWrite:['admin.console.enter','config.read','config.publish'],
  audit:['admin.console.enter','audit.read'],
  auditExport:['admin.console.enter','audit.read','audit.export'],
  keyStatus:['admin.console.enter','credential.metadata.read'],
  keyRotation:['admin.console.enter','credential.metadata.read','credential.key.rotate'],
  credentials:['admin.console.enter','credential.metadata.read'],
  devices:['admin.console.enter','identity.device.read'],
  deviceRevoke:['admin.console.enter','identity.device.read','identity.device.session_revoke'],
  credentialReplace:['admin.console.enter','credential.metadata.read','credential.secret.replace'],
  credentialTest:['admin.console.enter','credential.metadata.read','credential.secret.test'],
  credentialActivate:['admin.console.enter','credential.metadata.read','credential.secret.rotate','config.publish'],
  credentialRevoke:['admin.console.enter','credential.metadata.read','credential.secret.revoke'],
  budget:['admin.console.enter','budget.read'],
  budgetWrite:['admin.console.enter','budget.read','budget.update'],
  budgetReconcile:['admin.console.enter','budget.read','budget.reconcile'],
  budgetCorrect:['admin.console.enter','budget.read','budget.correct'],
  budgetExport:['admin.console.enter','budget.read','budget.export'],
} as const;

export type AdminCapability=keyof typeof adminAccess;
export type AdminPage='overview'|'access'|'config'|'audit'|'keyStatus'|'credentials'|'budget'|'devices'|'mcp'|'skills';

export function allowsAdmin(permissions:ReadonlySet<string>,capability:AdminCapability):boolean{
  return adminAccess[capability].every(code=>permissions.has(code));
}

export const loginClients=['windows','admin','other'] as const;
export type LoginClient=typeof loginClients[number];
export interface DeviceSession{
  deviceId:string;client:LoginClient;createdAt:string;lastRenewedAt:string;expiresAt:string;current:boolean;
}
export interface ManagedDeviceSessions{
  account:{userId:string;email:string;tenantId:string;enabled:boolean};devices:DeviceSession[];
}

import type {ReactNode} from 'react';
import {allowsAdmin,type AdminCapability} from '../../contracts/admin-access.js';

export function PermissionGate({permissions,capability,children}:{
  permissions:ReadonlySet<string>;capability:AdminCapability;children:ReactNode;
}){
  return allowsAdmin(permissions,capability)?children:null;
}

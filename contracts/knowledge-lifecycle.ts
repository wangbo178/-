export type LibraryAction='disable'|'resume'|'delete';
export type MutationInput={commandId:string;expectedVersion:string};
export type MutationAck={resourceId:string;state:string;rowVersion:string;cleanupId?:string};
export type CleanupStatus={cleanupId:string;kind:'LIBRARY'|'DOCUMENT';resourceId:string;kbId:string;
  status:string;phase:string;errorCode:string|null};

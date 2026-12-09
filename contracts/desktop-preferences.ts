export const privacyShortcuts=['Ctrl+Shift+F8','Ctrl+Shift+F9','Ctrl+Shift+F10','Ctrl+Shift+F11'] as const;
export const privacyHideActions=['stop','continue'] as const;
export type PrivacyShortcut=typeof privacyShortcuts[number];
export type PrivacyHideAction=typeof privacyHideActions[number];
export interface DesktopPreferences{
  shortcut:PrivacyShortcut;
  onHide:PrivacyHideAction;
  version:number;
}
export interface DesktopPreferencesInput{
  shortcut:PrivacyShortcut;
  onHide:PrivacyHideAction;
  expectedVersion:number;
}
export const defaultDesktopPreferences:Readonly<DesktopPreferences>=Object.freeze({
  shortcut:'Ctrl+Shift+F8',onHide:'stop',version:0
});

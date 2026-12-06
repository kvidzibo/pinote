import { contextBridge, ipcRenderer } from 'electron';
import type { BackendApi, PinoteApi } from './protocol.ts';

const backend = Object.fromEntries(['snapshot','add','edit','transition','tag','agent','schedule','create_tag','rename_tag','delete_tag','tag_folder','completions','kitty','image_add','image_prune'].map(operation => [operation, (params: unknown) => ipcRenderer.invoke('backend', operation, params)])) as BackendApi;
const api: PinoteApi = {
  ...backend,
  agentFields: () => ipcRenderer.invoke('agent-fields'),
  fieldSettings: () => ipcRenderer.invoke('field-settings'),
  saveFieldSettings: (footer, raw) => ipcRenderer.invoke('save-field-settings', footer, raw),
  openPreview: request => ipcRenderer.invoke('open-preview', request),
  updatePreview: (token, data) => ipcRenderer.invoke('update-preview', token, data),
  onPreviewClosed: callback => { ipcRenderer.removeAllListeners('preview-closed'); ipcRenderer.on('preview-closed', (_event, token, edit) => callback(token, edit)); },
  popupMenu: request => ipcRenderer.invoke('popup-menu', request),
  loadState: () => ipcRenderer.invoke('load-state'),
  acknowledgeWarning: () => ipcRenderer.invoke('acknowledge-warning'),
  saveState: state => ipcRenderer.invoke('save-state', state),
  watcherSettings: () => ipcRenderer.invoke('watcher-settings'),
  chooseWatcher: () => ipcRenderer.invoke('choose-watcher'),
  saveWatchers: (watchers, raw) => ipcRenderer.invoke('save-watchers', watchers, raw),
  kittySettings: () => ipcRenderer.invoke('kitty-settings'),
  saveKittySettings: (oneTaskPerTab, onTaskComplete, raw) => ipcRenderer.invoke('save-kitty-settings', oneTaskPerTab, onTaskComplete, raw),
  windowSettings: () => ipcRenderer.invoke('window-settings'),
  saveWindowSettings: (startup, imageView) => ipcRenderer.invoke('save-window-settings', startup, imageView),
  phoneLink: () => ipcRenderer.invoke('phone-link'),
  setPhoneLink: (enabled, renew) => ipcRenderer.invoke('set-phone-link', enabled, renew),
  dataStats: () => ipcRenderer.invoke('data-stats'),
  showDataFile: which => ipcRenderer.invoke('show-data-file', which),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  copy: text => ipcRenderer.invoke('copy', text),
  exportNote: note => ipcRenderer.invoke('export-note', note),
  openLink: url => ipcRenderer.invoke('open-link', url),
  viewImage: hash => ipcRenderer.invoke('view-image', hash),
  collapse: collapsed => ipcRenderer.invoke('collapse', collapsed),
  fit: (height, minimum) => ipcRenderer.invoke('fit', height, minimum),
  onCloseRequested: callback => { ipcRenderer.removeAllListeners('close-requested'); ipcRenderer.on('close-requested', () => callback()); },
  finishClose: () => ipcRenderer.invoke('finish-close'),
  cancelClose: () => ipcRenderer.invoke('cancel-close'),
};
contextBridge.exposeInMainWorld('pinote', Object.freeze(api));

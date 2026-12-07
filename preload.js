const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  setSyncSettings:  s  => ipcRenderer.send('set-sync-settings', s),
  getSyncSettings:  () => ipcRenderer.invoke('get-sync-settings'),
  isPackaged:       () => ipcRenderer.invoke('app-is-packaged'),
  pickToneFile:     () => ipcRenderer.invoke('pick-tone-file'),
  checkForUpdates:  () => ipcRenderer.invoke('check-for-updates'),
  installUpdate:    () => ipcRenderer.send('install-update'),
  onUpdateStatus:   cb => ipcRenderer.on('update-status', (_, data) => cb(data)),
  getUpdateStatus:  () => ipcRenderer.invoke('get-update-status'),
  getUpdatePrefs:   () => ipcRenderer.invoke('get-update-prefs'),
  setUpdatesPaused: p  => ipcRenderer.invoke('set-update-paused', p),
  listVersions:     () => ipcRenderer.invoke('list-versions'),
  installVersion:   v  => ipcRenderer.invoke('install-version', v),
});

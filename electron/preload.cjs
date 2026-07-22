const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktopAPI', {
  health: () => ipcRenderer.invoke('health'),
  startJob: (config) => ipcRenderer.invoke('start-job', config),
  getJob: (id) => ipcRenderer.invoke('get-job', id),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  chooseFile: (options) => ipcRenderer.invoke('choose-file', options),
  chooseOutput: () => ipcRenderer.invoke('choose-output'),
  openPath: (targetPath) => ipcRenderer.invoke('open-path', targetPath),
  timelinePreview: (data) => ipcRenderer.invoke('timeline-preview', data),
  timelineEditUpdate: (data) => ipcRenderer.invoke('timeline-edit-update', data),
  timelineEditConfirm: (data) => ipcRenderer.invoke('timeline-edit-confirm', data),
  timelineEditCancel: (data) => ipcRenderer.invoke('timeline-edit-cancel', data)
});

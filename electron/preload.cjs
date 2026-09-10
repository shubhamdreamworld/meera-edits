const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('desktopAPI', {
  health: () => ipcRenderer.invoke('health'),
  startJob: (config) => ipcRenderer.invoke('start-job', config),
  getJob: (id) => ipcRenderer.invoke('get-job', id),
  cancelJob: (id) => ipcRenderer.invoke('cancel-job', id),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (patch) => ipcRenderer.invoke('save-settings', patch),
  getLastJob: () => ipcRenderer.invoke('get-last-job'),
  dismissLastJob: (id) => ipcRenderer.invoke('dismiss-last-job', id),
  resumeLastJob: (id) => ipcRenderer.invoke('resume-last-job', id),
  watchSeen: () => ipcRenderer.invoke('watch-seen'),
  saveProject: (payload) => ipcRenderer.invoke('save-project', payload),
  openProject: () => ipcRenderer.invoke('open-project'),
  watchFolder: (folder) => ipcRenderer.invoke('watch-folder', folder),
  unwatchFolder: () => ipcRenderer.invoke('unwatch-folder'),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  // Practice clips: the "Try it with sample clips" button on the Start screen.
  makeSamples: () => ipcRenderer.invoke('make-samples'),
  cancelSamples: () => ipcRenderer.invoke('cancel-samples'),
  samplesStatus: () => ipcRenderer.invoke('samples-status'),
  // Returns an unsubscribe function: the renderer adds this listener once, but
  // leaving a live ipcRenderer listener behind on every call would stack up.
  onSamplesProgress: (fn) => {
    const listener = (_event, data) => fn(data);
    ipcRenderer.on('samples-progress', listener);
    return () => ipcRenderer.removeListener('samples-progress', listener);
  },
  chooseFile: (options) => ipcRenderer.invoke('choose-file', options),
  chooseOutput: () => ipcRenderer.invoke('choose-output'),
  openPath: (targetPath) => ipcRenderer.invoke('open-path', targetPath),
  showInFolder: (targetPath) => ipcRenderer.invoke('show-in-folder', targetPath),
  // Dropped files arrive as File objects; only the preload may turn them into
  // real paths (the renderer is sandboxed).
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return null;
    }
  },
  timelinePreview: (data) => ipcRenderer.invoke('timeline-preview', data),
  timelineThumbnail: (data) => ipcRenderer.invoke('timeline-thumbnail', data),
  timelineEditUpdate: (data) => ipcRenderer.invoke('timeline-edit-update', data),
  timelineEditConfirm: (data) => ipcRenderer.invoke('timeline-edit-confirm', data),
  timelineEditCancel: (data) => ipcRenderer.invoke('timeline-edit-cancel', data),
  searchStatus: () => ipcRenderer.invoke('search-status'),
  searchBuild: (data) => ipcRenderer.invoke('search-build', data),
  searchCancel: () => ipcRenderer.invoke('search-cancel'),
  searchQuery: (data) => ipcRenderer.invoke('search-query', data),
  searchThumbnail: (data) => ipcRenderer.invoke('search-thumbnail', data),
  searchToJob: (data) => ipcRenderer.invoke('search-to-job', data),
  searchForget: () => ipcRenderer.invoke('search-forget'),
  // Returns an unsubscribe function, same as onSamplesProgress: the renderer
  // adds this listener once and must not stack a new one on every call.
  onSearchProgress: (fn) => {
    const listener = (_event, data) => fn(data);
    ipcRenderer.on('search-progress', listener);
    return () => ipcRenderer.removeListener('search-progress', listener);
  }
});

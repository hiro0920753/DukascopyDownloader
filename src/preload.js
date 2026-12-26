const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  selectOutputDirectory: () => {
    return ipcRenderer.invoke("select-output-directory");
  },

  downloadData: (options) => {
    return ipcRenderer.invoke("download-data", options);
  },
  cancelDownload: () => ipcRenderer.invoke("cancel-download"),
  pauseDownload: () => ipcRenderer.invoke("pause-download"),
  resumeDownload: () => ipcRenderer.invoke("resume-download"),
  listHistory: () => ipcRenderer.invoke("list-history"),
  storageInfo: () => ipcRenderer.invoke("storage-info"),
  getSettings: () => ipcRenderer.invoke("get-settings"),
  saveSettings: options => ipcRenderer.invoke("save-settings",options),
  scanDatasets: rebuild => ipcRenderer.invoke("scan-datasets",rebuild),
  planUpdates: keys => ipcRenderer.invoke("plan-updates",keys),
  updateDatasets: () => ipcRenderer.invoke("update-datasets"),
  revalidateDatasets: keys => ipcRenderer.invoke("revalidate-datasets",keys),
  trashDatasets: keys => ipcRenderer.invoke("trash-datasets",keys),
  selectConversionFiles: () => ipcRenderer.invoke("select-conversion-files"),
  analyzeFiles: options => ipcRenderer.invoke("analyze-files", options),
  exportAnalysis: options => ipcRenderer.invoke("export-analysis", options),
  convertFiles: options => ipcRenderer.invoke("convert-files",options),
  getTheme: () => ipcRenderer.invoke("get-theme"),
  setTheme: theme => ipcRenderer.invoke("set-theme", theme),
  openOutput: target => ipcRenderer.invoke("open-output", target),

  onDownloadProgress: (callback) => {
    const listener = (_event, progress) => {
      callback(progress);
    };

    ipcRenderer.on("download-progress", listener);

    // 後でイベントを解除できるように関数を返す
    return () => {
      ipcRenderer.removeListener("download-progress", listener);
    };
  },
});

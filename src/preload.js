const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("electronAPI", {
  selectOutputDirectory: () => {
    return ipcRenderer.invoke("select-output-directory");
  },

  downloadData: (options) => {
    return ipcRenderer.invoke("download-data", options);
  },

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
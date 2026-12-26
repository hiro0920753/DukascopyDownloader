const { app, BrowserWindow, ipcMain, dialog } = require("electron");
const path = require("node:path");

const { downloadAndSave } = require("./downloader");

function createWindow() {
  const mainWindow = new BrowserWindow({
    width: 760,
    height: 720,

    webPreferences: {
      preload: path.join(__dirname, "preload.js"),

      // HTML側からNode.jsを直接触らせない
      nodeIntegration: false,

      // preloadと画面を分離する
      contextIsolation: true,
    },
  });

  mainWindow.loadFile("renderer/index.html");
}

app.whenReady().then(() => {
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

/**
 * 保存先フォルダを選択する
 */
ipcMain.handle("select-output-directory", async () => {
  const result = await dialog.showOpenDialog({
    properties: ["openDirectory", "createDirectory"],
  });

  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }

  return result.filePaths[0];
});

/**
 * Renderer側からダウンロード要求を受け取る
 */
ipcMain.handle("download-data", async (event, options) => {
  try {
    validateDownloadOptions(options);

    const result = await downloadAndSave(options, (progress) => {
      event.sender.send("download-progress", progress);
    });

    return {
      success: true,
      result,
    };
  } catch (error) {
    console.error(error);

    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

function validateDownloadOptions(options) {
  if (!options) {
    throw new Error(
      "ダウンロード条件がありません。"
    );
  }

  if (
    !Array.isArray(options.instruments) ||
    options.instruments.length === 0
  ) {
    throw new Error(
      "通貨ペアを1つ以上選択してください。"
    );
  }

  for (const instrument of options.instruments) {
    if (
      typeof instrument !== "string" ||
      instrument.trim() === ""
    ) {
      throw new Error(
        "不正な通貨ペアが含まれています。"
      );
    }
  }

  if (!options.from || !options.to) {
    throw new Error(
      "開始日と終了日を入力してください。"
    );
  }

  if (options.from > options.to) {
    throw new Error(
      "開始日は終了日以前にしてください。"
    );
  }

  if (
    !Number.isInteger(
      options.timeframeMinutes
    )
  ) {
    throw new Error(
      "時間足は整数で指定してください。"
    );
  }

  if (
    options.timeframeMinutes <= 0
  ) {
    throw new Error(
      "時間足は1以上にしてください。"
    );
  }

  if (
    typeof options.outputDirectory !== "string" ||
    options.outputDirectory.trim() === ""
  ) {
    throw new Error(
      "保存先フォルダを選択してください。"
    );
  }
}
const path = require("node:path");

const {
  downloadAndSave,
} = require("./src/downloader");

async function main() {
  try {
    const result = await downloadAndSave(
      {
        instrument: "eurusd",
        from: "2026-07-30",
        to: "2026-07-30",
        timeframeMinutes: 1,
        outputDirectory:
          path.join(__dirname, "output"),
      },

      (progress) => {
        console.log(
          `${progress.percent}%`,
          progress.message
        );
      }
    );

    console.log("完了:", result);
  } catch (error) {
    console.error("失敗:", error);
  }
}

main();
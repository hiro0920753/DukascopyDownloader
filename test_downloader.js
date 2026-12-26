const path = require("node:path");

const {
  downloadAndSave,
} = require("./src/downloader");

async function main() {
  try {
    const result = await downloadAndSave(
      {
        instruments: ["eurusd"],
        from: "2026-07-30",
        to: "2026-07-30",
        timeframeMinutes: 1,
        qualityCheck: false,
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

    if (result.totalFileCount === 0) throw new Error("No live data was saved");
    console.log("完了:", result);
  } catch (error) {
    console.error("失敗:", error);
    process.exitCode = 1;
  }
}

main();

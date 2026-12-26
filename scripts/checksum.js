const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { version } = require("../package.json");

const name = "Dukascopy-Downloader-" + version + "-x64.exe";
const dist = process.argv[2] ? path.resolve(process.argv[2]) : path.join(__dirname, "..", "dist");
const hash = createHash("sha256");
const stream = fs.createReadStream(path.join(dist, name));
stream.on("data", chunk => hash.update(chunk));
stream.on("end", () => fs.writeFileSync(path.join(dist, "SHA256SUMS.txt"),
  hash.digest("hex") + "  " + name + "\n", "ascii"));
stream.on("error", error => { console.error(error); process.exitCode = 1; });

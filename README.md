# Dukascopy Downloader v1.0.0

Windows 10 / 11（64ビット）向けのソースコードです。

[Windows版 EXE を保存](https://github.com/hiro0920753/DukascopyDownloader/releases/download/v1.0.0/Dukascopy-Downloader-1.0.0-x64.exe)

[note第1弾](https://note.com/hiro_dev/n/n5bd5a83f150f) の初版です。データ取得に失敗する場合は [v2.0.0](https://github.com/hiro0920753/DukascopyDownloader/releases/tag/v2.0.0) をお使いください。

## 開発とビルド

WindowsでNode.js 24とnpmを用意し、このフォルダで以下のコマンドを実行します。

~~~powershell
npm ci
npm start
~~~

アプリを閉じてからテストとビルドを実行します。

~~~powershell
node test_candle.js
npm run build:portable
~~~

生成したEXEは dist フォルダに保存されます。公開用に package.json の作者名とアプリIDを変更しています。既存の配布EXEとはメタデータが異なります。

## ライセンス

[MIT](LICENSE)

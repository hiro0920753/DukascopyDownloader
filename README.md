# Dukascopy Downloader v2.0.0

Windows 10 / 11（64ビット）向けのソースコードです。

[Windows版 EXE を保存](https://github.com/hiro0920753/DukascopyDownloader/releases/download/v2.0.0/Dukascopy-Downloader-2.0.0-x64.exe)

[画像付きの使い方ガイド](https://hiro0920753.github.io/DukascopyDownloader/)

## 開発とビルド

WindowsでNode.js 24とnpmを用意し、このフォルダで以下のコマンドを実行します。

~~~powershell
npm ci
npm start
~~~

アプリを閉じてからテストとビルドを実行します。

~~~powershell
npm test
npm run build:portable
~~~

生成したEXEは dist フォルダに保存されます。公開用に package.json の作者名とアプリIDを変更しています。既存の配布EXEとはメタデータが異なります。

## ライセンス

[MIT](LICENSE)

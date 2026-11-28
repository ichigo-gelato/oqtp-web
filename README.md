# OQTP Web — 光で、ファイルを。

画面に表示するQRをカメラで読み取り、ネットワークを転送路として使わずにファイルを復元するブラウザアプリです。フォルダ内の各READMEと、親フォルダの「統合QR光学転送システム OQTP/1 実装仕様書 v1.0」を参照して新規実装しました。

**現在の実装は、一方向転送の動作可能なプレビューです。仕様書全体への適合を宣言するリリースではありません。** 実装済み・未実装の範囲は下記にまとめています。

## iPhoneから開く（インストール不要）

**公開URL: https://ichigo-gelato.github.io/oqtp-web/**

iPhoneのSafariと送信側のPCで、上記と同じURLを開いてください。Python・Rust・Node.jsのインストールは不要です。HTTPSで配信されるため、Safariのカメラ権限を許可して受信できます。

1. PCで小さなファイルを選びます。標準の「かんたん転送」はキー入力が不要です。
2. iPhoneで「受信する」を選びます。転送方法は両方で「かんたん転送」にします。
3. 初回はPCを「保守的」「QR 1個」「6 refresh」にして「送信を開始」。
4. iPhoneの「カメラを起動」を押して許可し、PCのQRを撮影します。
5. 候補が表示されたら「この転送を受信」。検証完了後に「ファイルを保存」を押します。Safariのダウンロードは「ファイル」アプリのダウンロードフォルダ等で確認してください。

Safariで直接開いてください。SNS等のアプリ内ブラウザではカメラや保存の利用に制限があることがあります。最初は数KiBの小さなファイルで確認できます。端末が1台だけでも、画面下部の「ブラウザ内の転送テストを実行」でWASM動作を確認できます。

### 進んでいるかを確認する

- **送信側**: QRの表示枚数、経過時間、初回データの表示率が増えます。初回100%後も欠落補完のため繰り返します。相手からのACKはないため、受信完了を送信側が自動判定することはなく、「相手の受信状況：未確認」と表示します。
- **受信側**: カメラ起動→QR検出→受信候補→受信中→検証完了をQR/カメラのすぐ上に表示します。ブロックが完成する前からデータ個数・収集の目安・新規シンボルの速度が増えます。収集率は復元保証ではなく、追加repairが必要な場合があります。最終検証成功まで100%にはしません。
- 新しいデータが3秒以上来なければ「新しいデータを待っています」と表示します。進捗は破棄しません。受信側に「受信完了 · ファイルの検証OK」と出たら送信を終了できます。

### iPhoneの全画面と処理負荷

「全画面」は通常のFullscreen APIを試し、未対応・拒否の場合もページ内の最大表示へ切り替えます。iPhoneのブラウザバーが残ることはありますが、エラーにはせずQR/カメラを画面いっぱいに表示します。上部の「全画面を閉じる」で戻れます。最大表示中も一時停止・受信承諾ができ、受信完了時には保存ボタンのある通常画面に戻ります。

受信は次の処理で軽量化しています。

- 標準のカメラは1280px・最大30fps。見つからない間は最大10回/秒、捕捉後はQR周囲25%のROIを**画素読み出し前に切り出し**ます。
- 全体再走査は500msごと、追跡は1秒で失効。別の位置・QR数の変更にも再捕捉できます。
- WASMのRGBA領域、グレースケール領域、QR検出器、Canvasサイズを再利用。同じQRのmodule bitmapを短時間に再検出した場合は重い復号を省略します。
- 四隅・module数から格子を直接読む経路を追加し、追跡失敗時は探索へ戻ります。読み取りWorkerを転送制御・保存から分離し、保存待ちが毎回次の撮影を止めない構造です。
- UIの数値更新を毎フレームから最大4回/秒へ減らし、sourceが全部揃ったブロックはFEC行列を作らず連結します。
- 「カメラの処理量」の**省電力**は960px・最大20fps、**高密度QR用**は1920px・最大30fpsです。設定は受信データを保持したまま変更できます。

送信側の標準密度・更新周期は変更していません。実機での速度と発熱は距離・端末・QR密度にも依存するため、[TESTING.md](TESTING.md) の合成比較値をiPhoneの温度・速度保証とはしていません。

詳細な設計判断と前後計測は **[REFACTOR_REPORT.md](REFACTOR_REPORT.md)** を参照してください。「診断・ビルド情報」ではWorker数1/2の比較、処理時間・保存待ち・版・WASM hashの表示と診断JSON保存ができます。通常はWorker 1個です。メモリ上で受信できた個数と、IndexedDBにcommitされた個数を区別し、最終commitまで「保存中」と表示します。

### GitHub Actions / Pagesの仕組み

`.github/workflows/pages.yml` が `main` へのpushと手動実行に対応しています。

1. GitHubのUbuntu環境に固定版Rustとwasm-packを用意。
2. Rustのテスト・静的チェックを実行。
3. RustからWASMをビルドし、`web/` にHTML/CSS/JS/WASM・ライセンス・ソース情報を準備。
4. ChromiumとWebKitで、リポジトリ名のサブパス配信・WASM起動・オフライン再起動を確認。
5. `web/` だけをGitHub Pagesへ公開。

実行時は完全な静的サイトです。Actionsがビルドし、PagesがHTTPSでファイルを配信します。Pythonは開発用サーバーおよびCIのビルドスクリプトとして使うだけで、iPhoneにも公開サイトのサーバーにも不要です。

公開状況は [GitHub Actions](https://github.com/ichigo-gelato/oqtp-web/actions/workflows/pages.yml) で確認できます。以後 `main` に変更をpushするとテスト後に自動更新されます。既存の転送中タブへのSW更新は待機するため、新版を使うときは一度すべてのタブ・ホーム画面版を閉じてから開き直してください。

別のリポジトリへforkする場合は、**Settings → Pages → Build and deployment → Source → GitHub Actions** を選び、Actionsからこのワークフローを実行します。公開URLは `https://<owner>.github.io/<repository>/` です。パスは相対参照なのでリポジトリ名を変更しても利用できます。ビルド時のソースリンクもActionsのリポジトリ名・commit SHAへ自動設定されます。

## ローカルで起動（開発用）

この `oqtp-web/` フォルダで実行します。

```sh
python3 scripts/serve.py
```

**http://127.0.0.1:8082** を開いてください。`web/pkg/` にビルド済みのWASMと接着JSを含めているため、利用時のRust・Node.js・npm installは不要です。HTMLファイルの直接ダブルクリックではなく、このローカルサーバーから開きます。

ポートを変更する場合:

```sh
python3 scripts/serve.py --port 8765
```

### 別の端末・スマートフォンで使う

カメラにはHTTPS、またはその端末自身のlocalhostが必要です。`http://PCのLANアドレス:8080` はスマートフォンでカメラを使用できる配信方法ではありません。

- `web/` の内容を信頼されたHTTPSの静的ホストへ配置し、両端末で同じURLを開いてください。
- 自前の証明書を使う場合、配信先端末で信頼され、アクセスするホスト名に対応した証明書を指定できます。

```sh
python3 scripts/serve.py --host 0.0.0.0 --port 8443 --cert /path/to/cert.pem --key /path/to/key.pem
```

配信サーバーは静的ファイルを提供するだけです。アップロードAPIはありません。Service Workerが初回の資産保存を終えれば、通信を切って再起動しても利用できます。静的ホストでも、付属サーバーの `scripts/serve.py` と同等のCSP・MIME設定を推奨します。

## 操作手順

### 送信側

1. 「送信する」を選びます。
2. 標準は「かんたん転送 · キー不要」です。暗号化したい場合のみ「共有キーで認証・暗号化」を選び、両端に同じ64桁のキーを設定します。
3. ファイルを選択またはドロップします。
4. 最初は「保守的」「QR 1個」「3〜6 refresh」で試すと、画面のQRを大きく、長く表示できます。
5. 「送信を開始」。必要に応じて全画面にしてください。
6. 受信側で「受信・SHA-256検証が完了しました」と出たら「送信終了」を押します。

一方向転送なので、送信側は自動終了しません。「一時停止」からの再開では同じセッション・object・ESIを保持します。「送信終了」後の再開始やページの再読み込みでは新しいセッションになります。

### 受信側

1. 「受信する」を選びます。標準のキー不要モードは入力不要です。暗号化モードを使う場合のみ、送信側と同じキーを入力します。
2. 「カメラを起動」を押し、QRの白い余白も含めて画面に収めます。
3. 受信候補のサイズ・暗号化表示を確認し、「この転送を受信」を押します。
4. ファイルが復元されるまでカメラを向けてください。取りこぼしたフレームは循環するsourceと追加repairから補います。
5. SHA-256検証完了後に「ファイルを保存」を押します。File System Access APIが使える場合は保存ダイアログへ書き出し、それ以外はブラウザのダウンロード機能を使用します。

「QR画像を読み込む」でも、スクリーンショット等の静止画像から同じRust復号器でフレームを取り込めます。

### 中断・再開・削除

- 「カメラを停止」は撮影を止めます。受信状態はメモリに保持します。
- 「受信を終了（保存データは保持）」は画面の受信を終了し、設定や役割を変更可能にします。
- リロード後は受信時と同じ転送方法を選び、保存セッションから「再開」。暗号化した転送のみ同じ共有キーの再入力が必要です。保存済みフレームをCRC・必要なMAC・manifest整合性を検証しながら再投入します。未完ならカメラを起動して続きを受信します。
- 「削除」は選択したセッションのIndexedDBデータを削除します。
- 鍵を忘れた場合、暗号化された受信ログから元ファイルを取り出せません。ブラウザのストレージ消去・evictionでも再開できなくなります。

## 実装済み

| 領域 | 内容 |
|---|---|
| wire | 88-byteヘッダ、BE整数、CRC32C、方向別HMAC、MID、manifest、DATAの意味検査 |
| object | OQC1 container、ファイル名・MIME・サイズ・SHA、規定閾値でのgzip採用 |
| 暗号 | 32-byte PSK、HKDF-SHA-256、ChaCha20-Poly1305、Web Crypto由来の乱数、鍵のzeroize |
| FEC | raptorq 2.0.2、T=512/1024/2048、外側512-symbol block分割、OTI固定、source/repair循環、32フレーム単位の公平巡回 |
| QR | qrcodegen 1.8.0、quircs 0.10.3、Byte segment、生bytes、固定版/ECC、4-module余白、整数拡大、1/2/4 QR |
| 受信 | 利用者による候補承諾、重複除去、MAC検査後のFEC投入、object SHA→AEAD→gzip→container→file SHA検証 |
| UI | 日本語、ファイル選択・ドロップ、速度・密度変更、一時停止、全画面、カメラ選択、画像取り込み、ダウンロード |
| 保存 | Rust生成キー・検証済みframe bytesのIndexedDB保存、32件/100ms目安のバッチ、再読込復元、最大8保存セッション |
| オフライン | 外部CDNなし、静的JS/CSS/WASMの一括キャッシュ、既存クライアント使用中はSW更新を待機 |

通信形式・暗号・FEC・QR生成/復号はRustです。JavaScriptはDOM、Canvas、カメラ、Workerメッセージ、IndexedDB、保存API、SWの接続を担当します。カメラ走査は専用の読み取りWorkerで行い、制御Workerで検証・復元、非同期の有界キューで保存します。busy中の画像をキューに溜めず破棄します。未保存はin-flight込み4 MiB、制御へ渡すpayloadは1 MiBを上限とします。

### 仕様との差分・今後の実装対象

- **ONEWAYのみ**。BEACON/ACK/CLOSE/CANCELの状態処理、AUTO/PREFER_BIDIR、自動速度調整、逆経路復帰は未実装です。wire codecのfixture試験で制御フレームのバイト整合性は検査しますが、制御プロトコルとしては使用しません。
- 保存形式はプレビュー固有の「manifest＋認証済みDATAログ」です。仕様書のsessions/symbols/blocks/sender/results分割、blockコミット通知、採番予約、送信objectの永続化は未実装です。旧プレビュー保存形式との将来互換は保証しません。
- 送信側はリロードをまたいで再開できません。送信中の内容はメモリに保持されます。
- 低メモリストリーミング最終検証、50ms以内のgzipジョブ分割、Workerの自動再起動、30日経過データの自動削除は未実装です。
- 操作を簡単にするためUIの既定をCLEARに変更しています。キー不要モードは暗号化・送信元認証を提供せず、画面を撮影できる人が読み取れます。PSK-AEADは明示選択でき、自動的にCLEARへ降格することはありません。これは元の統合仕様の「PSK既定」と異なるUI方針です。
- 入力上限は64 MiB。**実ブラウザ/実機で64 MiB転送、512 MiBメモリ予算、速度目標を検証した結果はありません**。検証範囲は [TESTING.md](TESTING.md) を参照してください。
- メモリ上の復元ブロック数とIndexedDBのコミット済みブロック数を分離していません。双方向ACKを実装する際は、コミット前の進捗をACKに使用しないよう変更が必要です。
- 旧3製品とのwire互換、複数ファイル/フォルダ、カラーQR、動画/GIF出力、native UIは対象外です。

## ソース構成

```text
src/wire.rs       固定wire形式・CRC32C・HKDF/HMAC・manifest検査
src/object.rs     container・gzip・AEAD・最終検証・表示名の安全化
src/transfer.rs   source/repairスケジューラ・受信器・LRUデコーダ
src/qr.rs         QR matrix生成（旧走査器は比較試験専用）
src/scanner.rs    crop計画・四隅追跡・射影格子・探索/復号
src/lib.rs        wasm-bindgen API
src/tests.rs      native試験
web/app.js        UI・状態表示・保存ダイアログ
web/capture.js    video callback・撮影前crop・画素読み出し
web/reader-pool.js / decoder-worker.js  有界のQR読み取り経路
web/worker.js     wire検証・重複排除・復元・制御世代
web/durable-writer.js  commit管理・有界保存待ち・flush
web/render.js     module画像と整数拡大・小さな先読み
web/storage.js    IndexedDB adapter
web/sw.js         オフラインキャッシュ
web/pkg/          ビルド済みWASM・生成JS・型定義
scripts/serve.py  CSP付きHTTP/HTTPS静的サーバー
scripts/build.py  WASMビルド・内容ハッシュによるSWバージョン・SHA256SUMS
tests/           Chromeによるブラウザ試験
fixtures/        リポジトリ単独で使えるwire検証ベクトル
benchmarks/      変更前/後の合成計測raw JSON
.github/workflows/pages.yml  GitHub Pagesへの自動ビルド・公開
```

## ビルド・試験

開発用の要件:

- Rust **1.100.0**（`rust-toolchain.toml`で固定）と `wasm32-unknown-unknown`
- wasm-pack **0.15.1**
- Python 3
- ブラウザ試験のみ: Node.js、npm、Google Chrome

```sh
rustup target add wasm32-unknown-unknown
python3 scripts/build.py
```

`npm run build` も同じビルドを実行します。Cargo.lockを使用し、生成した資産の内容ハッシュでService Workerのキャッシュ名を更新します。ビルド後は `web/` 全体を一緒に配置してください。HTMLやJSのみを手作業で配置すると、以前のキャッシュが残るため、変更後はビルドしてください。

```sh
cargo test --release --locked
cargo clippy --all-targets --locked -- -D warnings
cargo fmt --check
npm ci
npm test
npx playwright install chromium webkit
npm run test:pages
BROWSER_ENGINE=webkit npm run test:pages
```

ブラウザ試験は `127.0.0.1:18080` にサーバーを一時起動します。Playwrightの `channel: 'chrome'` を使用するため、Google Chromeをインストールしてください。

画面下部の「ブラウザ内の転送テストを実行」では、65,537 bytesの暗号化転送に約33%の決定的フレーム欠落を入れてWASM内で復元検証できます。これはQR画像・カメラを通さないcodec試験で、実機転送速度の測定ではありません。

前後計測の再現コマンドと条件は [benchmarks/README.md](benchmarks/README.md) にあります。iPhone実機では同条件のファイル・距離・fpsで各5回の診断JSONを記録し、新規シンボル率と検証・保存完了時間を比較してください。版は診断欄のcommitとWASM SHAで確認できます。`working tree` はローカル未commit変更を含むビルドです。

## ライセンス

本アプリは **[AGPL-3.0-or-later](LICENSE)** です（Copyright © 2026 OQTP Web contributors、無保証）。AGPLに従って再配布・改変できます。既存3プロジェクトのソースや画像資産をコピーせず、仕様とライブラリAPIから作成しています。依存ライブラリはそれぞれ元のライセンスが適用されます。[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) と各crateを参照してください。

公開ページのフッターからAGPL本文・依存ライセンス・そのビルドのcommitに対応するソースコードへアクセスできます。ライセンス本文とソース情報はオフラインキャッシュにも含みます。

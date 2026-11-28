# 受信経路リファクタ・性能調査結果

実施日: 2026-11-28。ワークスペースの `OPENCODE_REFACTOR_PLAN.md` に沿って実装。

## 1. 調査と基準版

- 対象: `oqtp-web/`、開始時HEAD **68fb448**、Gitの作業ツリーはclean。対象配下の追加AGENTS.mdはなし。
- 比較用の `decimen-optical-transfer/` は読み取りのみ。`receive/worker.ts` の `readTracked`、`receive/main.ts` の撮影前crop、`shared/fountain.ts` のsystematic carousel＋XOR修復、`send/qr-frame.ts` の固定マスクを確認。
- 比較元の実装やZXing資産はコピーせず、引き続きquircs/qrcodegen/RaptorQを使用。
- 旧スクリーンショットの0%表示と現在のコードを混同しない。今回の基準版には収集率・ROI・bitmap cache・バッファ再利用がすでにある。

確認した主要な問題:

1. **撮影前の画像削減がない**。Rust内のROIとは別に、JSは毎回1280×720全体を読み、転送し、WASMへコピーしていた。40フレームで147,456,000 bytes。
2. **読み取り、復元、IDB保存が同じWorkerのPromise chain**。保存commit待ちが次の読み取りへの応答を遅らせ得る。
3. **ROIでも毎回identify**。四隅とmodule数を使った探索省略はなかった。
4. **再捕捉の遅れ**。小さい案内QRの領域の後に大きいDATA QRが来る合成条件では、40フレーム中9 payload、新規4 DATAしか取得できないケースがあった。実機の過去の症状の原因と断定はしない。
5. **送信の細かい負荷**。moduleごとの大量のfillRect、セルごとのレイアウト取得、Worker応答を待ってから次のrAFを登録、毎回の案内QRマスク探索があった。
6. **準備時の無駄**。「圧縮しない」でもgzip試行をしていた。

## 2. 新しい境界

```text
app.js                    UI・利用者操作・状態表示
  capture.js              video callback / drawImage / crop / getImageData
    reader-pool.js        読み取りWorker 1個（比較用に2個も選択可）
      decoder-worker.js   WASM画像コピー / scanner.rs / 生payload
  worker.js               CRC/MAC / セッション / 重複排除 / RaptorQ / 最終SHA
    durable-writer.js     有界キュー / 非同期strict commit / flush
      storage.js          既存IndexedDB schema=1
```

- 読み取り結果の矩形・四隅・module数・再探索要求はRustから返す。撮影側はそのplanに従って**読み出す前に切り出す**。別のQRを含む全体走査も定期的に行う。
- 読み取りWorkerは実行中1件、待ちフレーム0件。全Workerがbusyなら画素読み出し前に破棄。
- 制御向けpayloadは最大1 MiB、保存待ちはin-flight分を含め最大4 MiB。上限接近時は新規投入を止め、無制限に蓄積しない。
- 読み取り結果を受け取った時点で読み取りWorkerを解放し、制御・保存の完了は次の撮影の必須条件にしない。
- 停止、初期化、モード切替では世代を進める。旧読み取り結果と、制御Workerで未処理の旧世代payloadを捨てる。2 Workerの古い結果でROI planを巻き戻さない。
- 保存は最大32件/100msのバッチ。durabilityは従来通り**strict**。commit成功前は保存済み数を増やさない。最終検証済みでも未commitなら `PERSISTING` とし、flush後のみ `VERIFIED` を通知。
- 保存失敗は画面へ伝播し、未保存レコードを保持して入力停止。flush待ちをrejectし、busy/Promise chainを固着させない。通知callbackの例外もcommit chainを壊さない。
- 既存ログのkeyとframe bytes、ストア名を変えていないので旧ログを再投入可能。暗号化・ハッシュ検証の省略なし。

## 3. 実装した改善と採用判断

### 画像経路

`src/scanner.rs` は全体探索で得た四隅に射影変換を当て、追跡時はmodule中心をサンプリングして同じquircsのECC/復号へ渡す。失敗時は同じcropでidentifyへ戻り、それも失敗したら次の入力を全体走査へ戻す。サイズ/向きの変更・1秒の追跡失効・最大500msの全体探索を維持する。

同一bitmap cacheは探索省略側でも利用する。全体探索で複数QRのfinderが混同される回転fixtureに対しては、**検出があったが有効trackが一つも作れなかった場合のみ**別向きで1回再探索する。正常な追跡・白紙・有効な重複QRに回転探索を課さない。

解像度・fpsの既定は前版の1280px/最大30fpsのまま。低解像度化で数字を稼いでいない。ImageBitmap＋OffscreenCanvasへの置換もしていない。

### 送信・境界往復

- module画像を再利用ImageDataへ書き、整数nearest-neighborで拡大。静かな余白4 moduleを維持。
- layoutはResizeObserverで取得し、毎フレーム/各セルで取り直さない。
- 先読みは最大1 tick。次のrAF登録をQR生成のawaitより先に行い、描画はrAF上で行う。停止/新規転送後の生成結果を世代で捨てる。停止中は継続rAFを止める。
- 案内フレームは同一bytesを反復し、そのQR matrixをキャッシュ。既存の規定で同一フレームの反復は許容される。新しく組み立てるDATAのsequenceは引き続き増加。
- moduleと保存用bytesはJS数値配列ではなくUint8Arrayで渡す。制御Workerのbatch ingestではpayloadごとのUI snapshot生成を避ける。
- gzip無効時の不要な圧縮試行を省略。圧縮採用閾値、形式、暗号順序は変更なし。

**固定マスクは未採用**。native v20の20生成ではauto約31.8ms、mask 0約1.5msだったが、固定maskでの実カメラ復号率を測れていない。規範のauto penalty選択を維持し、キャッシュと先読みで改善した。新デコーダ・FEC/wireの全面置換もしていない。

## 4. 前後計測

macOS Apple Silicon、Chrome 158 / WebKit 27.2、release WASM。基準はGit worktreeの68fb448。結果は `benchmarks/*.json`。**実カメラ、iPhone温度、端末間転送速度の測定ではない**。

### 同一密度DATA画像・各5回の中央値

1280×720、40フレーム。QRは位置・倍率・Tを固定し、毎フレーム異なるDATA。固定のバイト列と毎セッション新規SIDを使用する。時間は40枚の合計ms。途中の案内QRを取り除いた**画像処理比較**なので、このシーンの`unique=0`はmanifest未投入による意図した値であり、goodputとして使用しない。

入力は可能な速度で順次処理し、再探索期限の判定には34ms刻みの仮想撮影時刻を渡す。実画面の30fps表示や実カメラの露光を再現する試験ではない。

| Engine / T | QR生成 前→後 | 描画 前→後 | pixel読出 前→後 | WASMコピー 前→後 | QR処理 前→後 | payload取得 前→後 |
|---|---:|---:|---:|---:|---:|---:|
| Chrome / 512 |100.9→80.5|18.0→4.6|101.2→51.4|7.1→2.3|212.6→83.3|39→40|
| Chrome / 1024 |164.8→134.3|29.1→8.8|128.5→64.0|7.0→4.1|316.8→123.4|40→40|
| Chrome / 2048 |320.9→265.6|53.7→15.3|196.4→69.5|6.7→4.8|505.9→163.1|40→40|
| WebKit / 512 |101→81|31→4|27→23|3→1|202→85|39→40|
| WebKit / 1024 |156→136|57→7|32→34|4→4|301→120|40→40|
| WebKit / 2048 |305→270|116→11|40→37|5→3|477→163|40→40|

画像bytesは147,456,000から、T=512で61,104,216、1024で90,979,200、2048で95,987,520へ減少。WebKit v27のQR処理は約60%短縮した一方、同条件のpixel読出は32→34msで改善していない。集計値を都合よく置き換えずraw 5回の値も保存した。

### 小さい案内QR→大きい本体QRへの切替

固定の左上位置に版の異なるQRを描画する、再捕捉に厳しいシーン。各1回の探索用計測。Chromeで40入力中、新規DATAは各Tとも4→32、取得payloadは9→35。後のQR処理時間は増える場合もあるが、旧版が読めなかった本体を復号しているため、処理時間だけで優劣を付けない。この4→32を実機の「8倍高速」と表現しない。

### 元bytes・最終SHAまでのcodec完了

画像を通さない別計測。xorshift32 seed=0x12345678の圧縮しにくいbytesと、反復Aを分け、T=512、約20%の決定的DATA消失で完了まで実行。元サイズ0 / 16,384 / 600,013 bytes、各5回、すべて元bytes/SHA一致。

WebKitで600,013-byte非圧縮・3ブロックは、wire=600,114、2,310送信機会で前後とも復元。完了処理時間の中央値145ms（144–159）→109ms（108–122）。gzipの無駄な試行の削減等を含む。反復Aはwire=738、5送信機会、14ms→13ms。これはカメラを通すend-to-end時間ではない。サブms値はWebKitの時計分解能で0になることがある。

### 読み取りWorker数: 各5回、24画像

探索Worker自体の比較のためfull-image要求を使用。全runで24/24 payload取得。

|Engine|1個 wall中央値|2個 wall中央値|1個/2個のWASM領域|
|---|---:|---:|---:|
|Chrome|280.9ms|140.6ms|7,929,856 / 15,859,712 bytes|
|WebKit|282ms|148ms|同上|

WASM領域はプロセスRSSではない。ChromeのWorker処理時間合計は約266msでほぼ不変、WebKitは2個で増加するrunもあった。並列化はwallを短くするが省電力の証明ではなく、**既定1個**、診断設定で2個を比較可能にした。

## 5. 診断情報

通常画面には収集率、新規速度、受信個数と**保存済み個数/保存待ち**を表示する。詳細は「診断・ビルド情報」で有効化した場合のみ毎秒描画する。集計は小さいカウンタに留め、大量の毎フレームログは出さない。

取得できるもの: 実camera width/height/fps、実表示tick/QR数・間隔、draw/readback/reader往復/WASMコピー、探索/復号時間・追跡hit/attempt、制御往復・validation/FEC/最終検証、認証/形式エラー、無視フレーム、ブロック別収集数、commit時間/未保存bytes/キュー長、WASM容量、利用可能時のみJS heap。復号成功とQR検出は別カウンタ。validation値はboundaryを含み、FEC/objectのRust内時間は別項目にする。

JSONには鍵、ファイル名・内容、SID、カメラ画像を含めない。単調時計の起点、初回symbol/検証完了、原サイズ/wireサイズも記録するため、実効新規シンボル率と完了時間を比較できる。

## 6. 正しさ・障害試験

- Rust **10テスト**: 既存wire 8正常/3異常、空ファイル、暗号化/CLEAR、gzip、3種T・複数block・repair-only消失復元、部分進捗に加え、crop/射影格子、binary payload、複数QR、90度回転、サイズ変更、移動・全体再捕捉、mask比較。
- `npm test`: **6ブラウザ試験＋4境界単体試験**。Chrome/WebKitの両方でPASS。保存遅延、in-flightを含む上限、失敗時保持/flush reject、通知例外、Workerの待ち行列なし・遅着破棄、制御世代、重複/逆順/消失、日本語名・最終bytes、commit後のVERIFIED、ダウンロード・reload復元。
- Pages: Chrome/WebKitともPASS。サブパス、CSP、WASM MIME、iPhone向け最大表示、offline起動と**offlineでの独立読み取りWorker起動**。
- `cargo clippy --all-targets -- -D warnings`、`cargo fmt --check`、`python3 scripts/build.py`。
- 実機iPhone、実ディスプレイ→実カメラ、長時間温度/RSS、64MiB、Safari実quota/電源断の障害注入は未実施。decimenとの同条件実機比較も未実施。

## 7. iPhoneでの確認と版の区別

1. 公開する場合はこの変更をGitHubへ反映し、Pages Actionsの成功を確認する。ローカルの未commit版ではbuild表示に `working tree` が付く。
2. iPhoneでこのサイトの全タブとホーム画面版を閉じ、開き直す。SWは既存の転送を途中更新しない。
3. 「診断・ビルド情報」のcommit短縮値とWASM SHA先頭8桁を確認する。公開先の `source.json`、使用WASM、GitHub Actionsのcommitを照合し、旧UI/旧WASMを区別する。
4. 最初にWorker 1、T=512/1024、QR 1個、同じfps・距離・画面輝度で各5回。圧縮しにくいファイルと反復テキストを分け、診断JSONを保存。
5. 新規個数/秒と**最終検証＋保存までの時間**、busy率、追跡hit率、readback/scan/commitを比較する。その後同条件でWorker 2を試す。検出fpsだけを転送速度としない。
6. 数分の継続で温度感・速度低下を記録する。解像度・fpsを変えた結果は同条件比較と別表にする。

## 8. 残課題と優先度

1. **iPhone実機データ**: 1/2 Worker、30fps、密度、手ぶれ・glare・複数QRで各5run。実表示fpsと送信QR生成待ちも同時記録。
2. **QR生成**: auto maskはまだ大きい。固定maskの実カメラ成功率を比較するまでは既定を変えない。小さな先読み以上にキューを増やさない。
3. **条件の厳しい画像**: 射影格子は最適条件では有効だがrolling shutter/ぼけの保証ではない。必ず探索fallbackを維持しfixtureを増やす。
4. **大容量・長時間**: 元の全object保持、最終復号/伸長の同期処理、完了block RAM保持、FEC_RETRY後の旧symbolログ保持は残る。今回有界化したのは未保存bytes/画像/payload経路であり、全64MiB転送のメモリ上限達成を主張しない。
5. 制御Workerの長いFEC/最終検証の間は有界backpressureで撮影を落とす。実機traceで主要な待ちになった場合にのみ段階実行等を検討する。wire/暗号/RaptorQを先に置換しない。

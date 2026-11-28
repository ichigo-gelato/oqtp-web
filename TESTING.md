# 動作確認記録

実施日: 2026-11-27〜28。最新リファクタの条件・raw値・限界は [REFACTOR_REPORT.md](REFACTOR_REPORT.md) を参照。

## 環境

- macOS / Apple Silicon
- Rust 1.100.0、wasm32-unknown-unknown
- wasm-pack 0.15.1
- Node.js 26.13.1
- Python 3.9.6
- Google Chrome 158.0.8127.89 / Playwright、headless
- 正確な依存解決はCargo.lock、package-lock.jsonを参照

## PASS

### Native: `cargo test --release`

10個のテスト関数が成功しました。

1. **添付wireベクトル**: 正常8件のdecode→encode完全一致、不正3件の拒否、CRC32C check、HKDF object鍵、独立生成された空ファイル暗号文の復号・container復元。
2. **欠落ありFEC往復**: T=512/1024/2048、600,013-byte非圧縮・複数blockの暗号化転送。sourceをすべて落とし、さらに約1/3の送信機会を落としたrepairから復元。空ファイル、1 byteのCLEAR、1 MiBの圧縮可能データも往復。
3. **QR画像往復**: v20-M / v27-L / v40-L / v15-Mの予定最大payloadを生成し、整数4倍のRGBA画像をquircsへ入力して生bytes完全一致。00..ffを含むバイナリpayload。
4. **不正入力**: 異なる鍵、ヘッダとbodyの各byteの1bit反転、すべての位置の切り詰め、末尾余剰、不正なobject長を拒否。
5. **gzip**: 連結した余剰memberを最終復元で拒否。
6. **部分進捗**: ブロック未完成・受信1 symbolの時点で収集率が0より大きくなり、送信側のsource表示数も増えることを確認。
7. **追跡走査比較**: 1280×720の合成画像20枚に、毎回異なるv20-MのQRを同じ位置へ配置。従来の全体走査と追跡走査で全payloadが一致。処理画素数18,432,000→7,130,952（約61%減）。一回のnative release計測は100.97ms→60.30ms（約40%短縮）。同一bitmapの短時間再検出で復号を省略し、追跡失効後の再捕捉も確認。数値は合成画像・nativeの処理時間で、実機カメラの転送速度やiPhoneの温度測定ではありません。
8. **撮影側crop・格子追跡**: 戻されたrectでRGBAを切り出し、異なる生binary QRを探索省略で取得。移動で失敗した次の全体走査で再捕捉。不正な領域を拒否。
9. **複数・回転・サイズ変更**: QR 2個、個別crop、90度回転と再探索、portrait寸法への変更、白紙への復帰。
10. **mask比較**: autoとmask 0の生成コストを比較。実装の既定はautoを維持。

### Browser: `npm test`

6つのブラウザ試験と4つの境界単体試験が、Chrome/WebKitの両方で成功しました。

1. **WASM暗号化転送**: UIから65,537 bytes、約33%欠落のcodec試験を実行して完全一致・SHA検証。
2. **QRから保存まで**: 実際の送信UIが描画したQRのPNGを、別ブラウザコンテキストの画像取り込みUIで復号。1,537 bytes、日本語名、PSK暗号化、受信候補の承諾、IndexedDB保存、ダウンロードbytes完全一致、リロード後の保存データ再投入・最終SHA一致。
3. **オフライン**: SWキャッシュ完了後にブラウザをofflineへ変更し、リロード。JS/WASM起動とWASM転送試験を再実行。
4. **カメラ経路**: getUserMediaをCanvas由来の合成video streamへ差し替え、キー入力なしの送信画面のQRをvideoに投入。requestVideoFrameCallback→再利用RGBA領域→Rust追跡復号→検証完了とcamera停止を確認。ChromiumとWebKitで実施。
5. **モバイル表示・入力**: 390×844 / DPR 3で横スクロールなし、キー不要の既定、0-byte送信、表示中/一時停止と「相手の受信は未確認」の区別、任意の暗号化モードの無効鍵エラー。ChromiumとWebKitで実施。
6. **制御世代・durability**: 旧世代フレームを拒否し、重複・逆順・20%消失の生binaryデータを復元。VERIFIED時点で保存待ち0、最終bytes・日本語名が一致。

単体試験: 遅延commit中の非同期enqueueと有界化、in-flightを含む上限、flush待ち、通知callback例外、保存失敗時の保持とreject、読み取りWorkerの待ち行列なし・世代変更後の遅着破棄・close後の即時reject。

### 静的・ビルド確認

- `cargo clippy --all-targets -- -D warnings`
- `cargo fmt --check`
- release WASMの生成
- ブラウザ試験はCSP付きの付属サーバーで実行

### GitHub Pages向け追加確認

- `npm run test:pages`: リポジトリ名と同じ `/oqtp-web/` サブパスで配信し、390×844のモバイル画面で確認。
- Chromium（Google Chrome）とWebKit 27.2の両方でPASS。WebKitはSafariのブラウザエンジンであり、iPhone実機テストそのものではありません。
- Pythonサーバーの独自HTTPヘッダーなしで、HTML内のCSPを使用。
- WASM/Worker初期化、65,537-byte欠落あり転送試験、WASMのMIME、AGPL本文、ビルド対象ソースへのリンク、SW scope、offlineリロードと再試験、offlineで初めて作る独立読み取りWorkerの起動を確認。
- 独立したリポジトリだけでテストできるよう、検証ベクトルを `fixtures/OQTP1_wire_vectors.json` に同梱。DATAの末尾ゼロを `pad_to` として圧縮表記していますが、展開後の8正常フレーム・3異常フレームは元の仕様書のfixtureと同じ内容です。

Pages向け試験にはFullscreen APIを無効にした状態で、390×844いっぱいのページ内最大表示と「全画面を閉じる」の動作確認も含みます。

CIでは `main` へのpush時にRustの10テスト、Clippy、fmt、release WASMビルドとChromium/WebKitのPages向け試験、WebKitでの送受信UI・境界試験を実行し、成功後にGitHub Pagesへデプロイします。

## 未実施 / 未達の受入条件

上記は統合仕様書の全受入項目の合格を意味しません。

- 実際のディスプレイ→実カメラによる転送、iOS Safari・Android・Firefoxでの確認
- 64 MiBファイルの実ブラウザ転送・メモリ測定・保存容量評価
- 仕様の100 seed消失/重複/順序シャッフル試験、独立RaptorQ実装とのrepair symbol照合
- 全40版のQR、回転・遠近・ぼけfixtureの一覧試験
- クラッシュ境界/電源断、quota不足の障害注入、部分受信の強制終了からの復旧試験
- 双方向状態機械・ACK整合性・送信側永続化（機能自体が未実装）
- RFC 8439/5869の公式全ベクトル、第三者セキュリティレビュー
- 性能目標の10-run計測、端末別の成功率、温度・電力

そのため、実測速度・全端末対応・仕様完全準拠を示す数値や表現は掲載していません。

# 開発者向けメモ

利用者向けの説明は [README.md](README.md)、検証の記録は [VALIDATION.md](VALIDATION.md)、デザインの基準は [DESIGN.md](DESIGN.md) にあります。

## 起動

ビルド不要の静的サイトです。Node.js 22以降で、リポジトリのルートから実行します（アプリの起動に `npm install` は不要です）。

```sh
npm start            # http://localhost:4173
PORT=8080 npm start  # ポートを変える
```

JavaScriptモジュールとService Workerを使うため、HTMLをダブルクリックする `file://` では動きません。オフライン機能とマイクは、HTTPSか `localhost` でだけ使えます。

## 構成

| ファイル                   | 役割                                                                                                    |
| -------------------------- | ------------------------------------------------------------------------------------------------------- |
| `index.html` / `style.css` | 画面と見た目。CSPは `index.html` の `<meta>` にあります                                                 |
| `app.js`                   | 最初の画面：2つの入口の切り替え、「音源から始める」（追加・ドラッグ＆ドロップ）、「保存した教材」の一覧（空のうちは隠す）・削除と取り消し、保存容量が残り少ないときの知らせ |
| `text-entry.js`            | 入口「テキストから始める」：言語・声・テキスト、音声づくりの進み具合と中止、止まった文の表示、作った音声とスクリプトを練習画面へ |
| `tts.js`                   | 音声づくり：Workerの管理（3分進まなければ中止）、出力の確認、文ごとの音声の保存（IndexedDB、最近使った最大48MiB・256文）、20分の確認、途中で止まったことの記録 |
| `tts-worker.js`            | Workerの中でKokoroを動かし、1文を24kHzの音声にする                                                      |
| `voices.js`                | 声とモデルの一覧（版を固定）                                                                            |
| `english.js` / `mandarin.js` | 英語（kokoro-jsの正規化＋eSpeak NG）と中国語（pinyin-pro＋Kokoro v1.1の記号）の読み                   |
| `audio-tools.js`           | WAVの作成（MP3にできなかったときの予備）、音声の連結、20分の確認、文のあとの無音の長さ、音声の読み込み                                 |
| `export.js` / `mp3-worker.js` | MP3の書き出し（全体・A–B・N文ごとのZIP・無音入り）                                                   |
| `model-files.js`           | このサイトのファイルを、初めて使うときにサイズとSHA-256を確かめて保存する（文字起こしと音声づくりで共通） |
| `practice.js`              | 練習画面（どの入口からも共通。音声を開くまでは隠す）：再生・A–B・速度・スクリプト（文字起こしと文の時刻の直しを含む）・詳しい設定（録音して聞き比べを含む）・ミニプレーヤー・Media Session・キー操作 |
| `ui.js`                    | 入口と練習画面で共通のお知らせ・エラー表示と「元に戻す」                                                |
| `player.js`                | 再生エンジン：A–B・回数・無音、タイマーの破棄、時刻の変換                                               |
| `audio-library.js`         | IndexedDBへの音声保存（20件まで、`MAX_AUDIO_FILES`）、削除と取り消し、保存前の再生確認                                     |
| `audio-import.js`          | 再生時のMIME補正、保存用に選んだファイルを一度だけ読み取り、所有済みファイルのコピーを省く                             |
| `transcript.js`            | スクリプトの文への区切り（英語・中国語）、波形の無音を使った時刻の対応づけ、文字コードの判別                  |
| `transcriber.js`           | 文字起こしの準備：モデルの受け取りと確認・保存（Cache Storage）、16kHzへの変換、無音での分割            |
| `transcribe-worker.js`     | Workerの中でWhisperを動かし、区切り（セグメント）ごとの時刻を返す。中国語は簡体字に直す                 |
| `vendor/` / `models/`      | Transformers.js・ONNX Runtime・OpenCC・phonemizer・pinyin-pro・lamejs・fflateと、Whisper baseのモデル（出所とライセンスは `vendor/README.md`） |
| `waveform.js`              | 低いサンプリングレートでの解析、波形の描画、無音での区切り                                              |
| `recorder.js`              | マイク録音（メモリ上だけ、最長60秒）                                                                    |
| `offline.js` / `sw.js`     | オフライン準備と更新、アプリ本体のキャッシュ                                                            |
| `scripts/serve.mjs`        | 開発用の静的サーバー                                                                                    |
| `scripts/bump-shell.mjs`   | キャッシュの版を上げるリリース用スクリプト                                                              |

保存先：音声はIndexedDB（`coaching-l-audio-library`）、設定と再生位置はlocalStorage（`kotonoha.audio.v1`、以前の版との互換のため名前はそのまま）。スクリプトは素材ごとに `kotonoha.transcript.v1:<素材のキー>`、文字起こしの言語は `kotonoha.prefs.v1`、選んだ入口は `kotonoha.entry.v1`、「テキストから始める」の入力中のテキスト・声・前回作った音声のキーは `kotonoha.textdraft.v1` です。テキストから作った音声も、音源と同じIndexedDBに保存します。文ごとの音声は `coaching-l-tts-clips`（IndexedDB）に、最近使った文を16ビットで置きます（最大48MiB・256文、最終使用時刻順に削除）。以前の版が保存した練習区間（`segments`）は、画面では使いませんが、保存したまま残します。練習のしかたは設定の `practice`（`shadowing` か `repeating`）で、無音の長さ（`gap`・`gapRatio`）はシャドーイングの間も選んだまま保存し、プレーヤーにはリピーティングのときだけ渡します。`practice` のない以前の設定は、無音があるか「文ごとに止める」（`sentencePause`）がONなら `repeating` として開きます。無音を選んでいない設定は、リピーティングにすると文（区間）の1.5倍になります。旧版の「音声全体」（mode: all）のくり返しと速度の段階アップの設定は、区間リピートOFF・元の速度として開きます。新しい全文リピート（mode: whole）はシャドーイング時だけ復元します。

## テキストからの音声づくり

COACHING-L シャドーイング（`coaching-l/shadowing`）の音声化機能を移植しました。英語は Kokoro-82M v1.0 の q8、中国語は Kokoro-82M v1.1-zh の fp32（q8はブラウザでNaNになるため、移植元の判断どおり）。

- 実行は `tts-worker.js`。Transformers.js と ONNX Runtime（WASM・1スレッド）は文字起こしと同じ `vendor/` のものです。kokoro-js は使わず、英語の読み（正規化と eSpeak NG）を `english.js` に移しました（移植後に下記の英語の読み補正を追加）。512トークンの上限は、kokoro-js の内部に頼らず自分で数えます。phonemizer はデータを `for await` で `ReadableStream` から取り出しますが、古いSafari（CIのWebKitを含む）はこれに対応しておらず、エラーも出さずに止まり続けていました。`stream-iterator.js` がその機能を補います（phonemizer より先に読み込む）。
- モデルと声のデータだけは Hugging Face から受け取ります（中国語のモデルは339MBで、GitHubに置ける1ファイル100MBを超えるため）。`voices.js` で版（コミット）を固定し、文ごとの音声のキーにも版を入れています。Transformers.js が Cache Storage（`transformers-cache`）に、声は `coaching-l-tts-voices` に保存するので、2回目からは通信なしで作れます。テキストは送りません。Workerにはページの CSP がかからないため、CSP は変えていません。
- Workerが使うこのサイトのファイル（Transformers.js・ONNX Runtime・phonemizer・pinyin-pro）は、`tts.js` の `RUNTIME_FILES` にサイズとSHA-256があり、初めて作るときに `model-files.js` が確かめて保存します。文字起こしで保存済みのファイルは写して使います。
- 移植元の確認で挙がった点への対応：3分の制限はモデルの受け取りが進むたびに数え直す。文のキャッシュはモデル・読み規則の版をキーに含め、最近使った最大48MiB・256文に制限する。20分の確認は1か所（`audio-tools.js`）で、作った音声・書き出す音声の実際の長さで行う。第三声は pinyin-pro 側では変えず、読みの修正後に `mandarin.js` が語のまとまりに沿って一度だけ変えます（`tests/mandarin.spec.js`）。
- 文の区切りはスクリプトと同じ `transcript.js` の `splitSentences` なので、練習画面でスクリプトを直しても、直していない文の時刻は残ります。
- 作った音声は、MP3（モノラル・24kHz・128kbps、1分で約1MB）にして保存します（WAVでは1分で約2.9MB）。MP3は書き出しと同じ `mp3-worker.js`（lamejs）で作ります。MP3の再生は、元の音より1,105サンプル（エンコーダー576＋デコーダー529、24kHzで約46ミリ秒）遅れて始まります。lamejsはこれを飛ばすための情報を書かないため、文の時刻をその分うしろへずらします（`export.js` の `MP3_DELAY_SAMPLES`）。MP3にできなかったときは、同じ音声をWAVで保存します。`mp3-worker.js` は読み込めたら最初に知らせ、10秒たっても知らせがないとき（モジュールのWorkerは、読み込めなくてもエラーにならないことがある）は、MP3にできなかったとみなします。
- 文の音声は、間を空けてつなぎます（文と文の間0.3秒、改行のところ0.6秒。`text-entry.js`）。スクリプトの文の時刻には、この間を含めません。
- 中国語の読み：pinyin-pro が文脈で読みの変わる字を辞書の読みで返すことがあるため、`mandarin.js` の `correctReadings` が `Intl.Segmenter` の語の区切りを使って直します。副詞を作る「地」（高兴地・慢慢地）は de、動詞のあとの「得」（跑得・说得）は de、「长得」の长は zhǎng。土地・特地・落地、获得・得到などはそのまま。規則に当てはまらないものは pinyin-pro の読みのままです。
- 動詞と補語（看不清・听懂・走过来）は、`Intl.Segmenter` が語を分けても続けて読みます（`complementJoins`）。Kokoro は語の区切り（`/`）ごとにわずかに間を空けるため、分かれているとシャドーイングしにくいからです。可能補語（動詞＋不/得＋補語）、結果補語（清懂见完动到住掉错好开）、方向補語（＋过出进回起上下＋来/去）が対象で、代名詞（我・你・他など）は動詞とみなしません。
- 読みの規則を変えたら、`tts.js` の対応する版を上げてください。中国語は `READING_VERSION`（5）、英語は `ENGLISH_READING_VERSION`（6）。文の音声を保存するキーに入っているので、変更した言語の文だけを作り直します。
- 生成の速さは現在も1.0です。聞き比べ前に0.9等へ一律変更しません。練習画面の再生速度は別の機能です。
- `mandarin-lexicon.js` は単語全体に対応する基本の読み（変調前）を持ちます。得の必要表現（我得走了）、可能補語（看得见）、好好＋よく使う動詞を文脈で補正します。軽声は0で表し、Kokoroに渡すときは5にします。`东西`のように意味で読みが変わる語は無条件の辞書に入れません。
- 第三声は語内の2音節・3音節（1+2/2+1）・4音節（2+2）を先に扱い、そのあと隣接する語の第三声を調整します。Misaki/PaddleSpeechの考え方を参考にしたブラウザ向けの限定的な処理であり、品詞解析・児化などを含む公式フロントエンド全体の移植ではありません。ICUの単語分割には環境差があります。副詞の境界や読点の間を一律に変える変更（過去に取り消した#17）は戻していません。
- 中国語の読みの版は5、英語は6です。版4は過去に公開して取り消されているので再利用しません。音声キャッシュを無効化するのは文単位の生成結果だけで、保存済み教材や設定は削除しません。
- MP3全体・無音追加なしの書き出しは元のバイト列をダウンロードします。切り出し等は従来どおりデコード・再エンコードします。保存容量を増やすPCMの教材別永続保存は行いません。

英語の補正は無料・ブラウザ内の処理です。金額を年号より先に一まとまりで扱い、数量の4桁を一律に年号読みへ変えません。`read` は yesterday / last night等と明確に結びつく限定的な過去形、`record` は依頼・命令など明確な動詞の用法だけを、eSpeakへの入力内でred / recórdに置き換えます。句全体を一度に読むので、周囲の語を細切れにしません。表示する原文やスクリプトは置き換えません。任意の文章の時制・品詞を完全に判定する処理ではなく、曖昧な文・固有名詞などの誤読は残り得ます。

文途中の改行は自動では結合しません。英語の入力欄で結合候補がある場合だけ補助ボタンを出します。`transcript.js` の `joinWrappedEnglishLines` で単独改行を整理し、文末・空行・箇条書き・話者ラベル・ハイフン区切りを残します。利用者が結果を確認して生成し、入力文・スクリプト・文キャッシュの対応を保ちます。変更直後は取り消せます。1文400文字の制限は引き続き適用します。

### 実音声での品質比較

モデル取得先（Hugging Face）へ接続できる開発環境で実行します。PlaywrightとChromiumが必要です。アプリのサーバーはスクリプトが一時的に起動して終了します。

```sh
node scripts/compare-tts.mjs
node scripts/compare-tts.mjs "你看得见吗？我得走了，请好好学习。" zf_002
node scripts/compare-tts.mjs "你看得见吗？我得走了，请好好学习。" zm_010
node scripts/compare-tts.mjs 'I read that book yesterday. Please record a message. It costs $1234.' af_heart
```

`test-results/tts-comparison-<時刻>/index.html` に、変更前（de2f4b2）の読み・変更後の読み、生成速度1.0/0.9/1.1、WAV/64kbps/128kbpsの比較音声を出します。音声は本物のWorkerと固定版Kokoroで作り、偽のテスト音では代用しません。失敗時は `result.json` を failed として保存し、完成した比較ページは作りません。モデルは端末にダウンロードしますが、原稿は外部に送りません。各話者は別々に実行してください。通常アプリの生成速度・保存データは変更しません。

英語の話者を指定した場合は、変更前（c3b2d77）q8／変更後q8／変更後fp32の3条件を、すべて速度1.0で比較します。モデルの切り替えは比較用ブラウザへの応答内だけで行い、アプリ本体のq8設定は変えません。`processingSeconds` はモデルの受け取り・生成・書き出しを含む時間で、純粋な推論時間ではありません。端末上の聞き比べと負荷を確認してからモデル変更を判断します。

聞き比べでは、同じ文章・同じ話者・再生1倍で、読み間違い、声調、軽声、間、文末の自然さ、子音の明瞭さを評価します。まずWAVで読みの変更前後を比べ、次に速度、最後に圧縮形式を比べます。テスト成功やファイル生成だけを聴感品質の合格とはしません。モデルの切り替えは、この比較で不足が残る場合の次段階です。

## 練習画面と入口

練習画面（`practice.js`）は、素材の出どころを知りません。入口は素材を用意して、次を呼ぶだけです。

```js
import { openPractice } from "./practice.js";
openPractice({
  file,             // 音声（File、またはBlob）。必須
  key,              // 設定とスクリプトの保存先。省略すると音声のファイル名・サイズ・更新日時
  name,             // プレーヤーに出す名前。省略するとファイル名
  script: {         // 素材についているスクリプト（省略可）
    text,           // 全文
    sentences,      // [{ text, start, end }]（秒）。省略すると貼り付けと同じく波形の無音から推し量る
  },
});
```

`script` は、その `key` にスクリプトがまだ保存されていないときだけ使います。利用者が直したスクリプトは上書きしません。「音源から始める」（`app.js`）は `file` だけを、「テキストから始める」（`text-entry.js`）は作ったMP3と、文ごとの時刻つきのスクリプトを渡します。文字起こし用のデータは、Cache Storageの `coaching-l-audio-model:<パス>:whisper-base-q8-2` に保存します。

## 文字起こし

- `transcriber.js` が、`MODEL_FILES` のファイル（約95MB）を初回だけ受け取り、サイズとSHA-256を確かめてからCache Storageに保存します。`sw.js` は `vendor/` と `models/` への要求をその保存先から返すので、保存後は通信なしで動きます。アプリ本体のキャッシュ（`FILES`）には入れていないため、文字起こしを使わない人は受け取りません。
- 音声は16kHzのモノラルにして、28秒以内のまとまりに分けます（区切りは最後の8秒のうちいちばん静かなところ）。音のないまとまりは飛ばします（Whisperは無音に文を作ってしまうため）。
- メモリ：変換元のエンコーダーは、使わない注意の重み（`encoder_attentions.0`〜`5`、計約430MB）も出力していました。ONNX Runtimeは出力を最後まで持ち続けるため、作業用メモリ（WASM）が約730MBになり、iPhoneでページが再読み込みされました。そこで `scripts/strip-encoder-attentions.py` で出力の一覧から外しています（ノードと重みはそのまま）。さらに、`navigator.deviceMemory` が8未満か不明なとき（Safariは不明）は、まとまりごとにWorkerを作り直してメモリを手放します。
- `transcribe-worker.js` は、Transformers.jsの `automatic-speech-recognition` を `return_timestamps: true` で動かし、Whisperの区切り（セグメント）ごとの時刻を受け取ります。ONNX RuntimeはWASM・1スレッドです。WASMを動かすため、CSPの `script-src` に `'wasm-unsafe-eval'` を加えています（JavaScriptの `eval` は許可していません）。
- `transcript.js` の `transcriptFromSegments` が、区切りの中の時間を、波形の音のある部分だけで単語（中国語は1字）の長さに応じて割り振り、`transcriptFromWords` が句読点と長い無音（1秒以上）で文に分けます。同じ句がすぐくり返されるとき（中国語4字以上、英語3語以上。大文字小文字と読点は問わない）は1回ずつの文にし、8秒を超える文は0.5秒以上の間でも、12秒を超える文はいちばん長い間で分けます（中国語は句点を省いて文がつながりやすいため）。文と文の間は、近く（0.6秒以内）にある波形の無音へ寄せます。スクリプトを直したときは `retimeSentences` が、変わっていない文の時刻を残します。
- モデルやライブラリを入れ替える手順は `vendor/README.md` にあります。

## リリース（キャッシュの版の更新）

アプリ本体は `sw.js` の `FILES` を版ごとに一式でキャッシュし、利用者の「新しいバージョンに更新する」で切り替えます。`FILES` に入っているファイルを変えたら、公開前に必ず次を実行してください。

```sh
npm run bump-shell
```

`sw.js` の `VERSION` と、`index.html`・`sw.js` のCSS／JSの `?v=` を1つ上げ、ファイルの内容のハッシュを `tests/shell-version.json` に記録します。`tests/release.spec.js` は、ファイルが変わったのに版が上がっていないと失敗します。モジュールやアイコンを足したときは `FILES` にも加えてください（入っていないとこのテストが失敗します）。

ローカルで変更が見えないときは、版を上げて更新するか、開発用ブラウザのService Workerを解除してください。

## テスト

Playwrightで実際のブラウザを動かします。テスト用の音声はローカルで作ったトーンです（教材は使いません）。

```sh
npm ci
npx playwright install chromium webkit
npm test                 # デスクトップChromium
npm run test:android     # Pixel 7設定のモバイルChromium
npm run test:safari      # デスクトップとiPhone 13設定のWebKit
npm run test:all         # すべて
```

- Linuxの `/usr/bin/chromium` があればそれを使います（CIではPlaywrightのChromium）。`CHROMIUM_PATH=/path/to/chromium npm test` で指定もできます。
- 録音のテストはChromiumの偽のマイク（`--use-fake-device-for-media-stream`）を使うため、WebKitでは対象外にしています。
- テキストからの音声づくりのテスト（`tests/text-entry.spec.js`）は、Kokoroの代わりに文の長さの音を返す偽のWorker（`tests/fixtures/fake-tts-worker.js`）を使います。本物のWorkerとその読み（英語・中国語）がブラウザで読み込めること、`RUNTIME_FILES` とディスク上のファイルの一致も確かめます。本物のモデルでの音声づくりは、モデルの取得が必要なため自動テストに入れていません。
- 文字起こしの画面のテスト（`tests/transcribe.spec.js`）は、Whisperの代わりに決まった単語を返す偽のWorkerを使います。モデルの受け取りと保存は本物で確かめ、`MODEL_FILES` とディスク上のファイルのサイズ・SHA-256も照合します。
- モバイル設定は画面幅・タッチ・ユーザーエージェントの模擬で、実機の確認にはなりません。

### CI（GitHub Actions）

テスト用OSは両ジョブとも `ubuntu-24.04` に固定しています。`ubuntu-latest` が26.04へ切り替わるとPlaywright 1.58.2ではブラウザを導入できないためです。OSを更新するときは、Playwrightの対応OSと両ブラウザの導入を合わせて確認してください。

`.github/workflows/test.yml` が、PRと `main` への変更ごとにChromium（デスクトップ・Android想定）とWebKit（デスクトップ・iPhone想定）を実行します。

WebKitのジョブは失敗してもPRを止めない設定です。失敗したときの画面の内容は、ジョブのログの最後に出ます。CIのWebKitで、音声の読み込みに5秒以上かかったことが2回あり、その2か所（`transcribe.spec.js` の `load` と `tts-speed.spec.js`）だけは再生ボタンを15秒まで待ちます。ほかの場所でも同じことが起きたら、ログの画面の内容で原因を調べてください。

オフラインのテスト（`offline.spec.js`）は、Playwrightの通信遮断（`context.setOffline`）を使わず、**テスト用サーバーを止めて**オフラインにします（`goOffline`。止めたあと、キャッシュ外のファイルが取得できないことを確かめます。オンラインに戻すときは同じアドレスで `reopen`）。Linux版WebKitは通信遮断のあとの読み込みで内部エラー（`WebKit encountered an internal error`）になるためです。この方法なら、Linux版WebKitでも、キャッシュからの起動・再読み込みを確かめられます。新しく**キャッシュからの起動・再読み込み**のテストを書くときは、この方法を使ってください。本物のWhisperのテスト（`transcribe.spec.js`）も、同じ理由で自分用のサーバー（`scripts/serve.mjs` の `serveFile`）を立て、それを止めてオフラインにします（通信遮断では、Linux版WebKitが選んだ音声ファイルを読み直せず `NotReadableError` になったため）。

ただし、この方法では端末の通信状態は変わりません（`navigator.onLine` は true のままで、`offline`／`online` の合図も出ません）。**通信状態への反応**（オフライン中は更新を始めない、合図を受けて状態を確かめ直す、など）を確かめるテストは、読み込み済みのページで `context.setOffline` を使ってください。既存の翻訳テストは、Service Workerを無効にした（`serviceWorkers: "block"`）読み込み済みのページで `context.setOffline` を使い、Linux版WebKitのCIを通っています。Service Workerを有効にした状態での通信の合図や更新の操作がLinux版WebKitで通るかは、まだ確かめていないので、書くときに別に確かめてください。

それでも次の2件は、Linux版WebKitでは失敗します。iPhone実機ではオフラインで使えることを確認済みです。

- `offline.spec.js` の「ブラウザを再起動してもオフラインで開ける」（デスクトップとiPhone設定で2件）。オフラインにする前、保存済みのプロファイルで開く最初の（オンラインの）オフライン準備が終わりません。通信の切り方とは関係がありません。

この2件は、テストの中で「Linux版WebKitでは失敗するもの」（`tests/helpers.mjs` の `expectLinuxWebKitFailure`、Playwrightの `test.fail`）として印を付けています。テストは消さずに毎回動かし、Linux版WebKitでは失敗すれば成功として数えます。そのため、WebKitのジョブは普段は成功（緑）になり、**新しい失敗が出たときか、この2件のどちらかが通るようになったときだけ**失敗（赤）になります。WebKitのジョブが赤になったら、必ず調べてください。この2件のどちらかが通るようになったら、そのテストの印を外してください。ChromiumやMac・iPhoneのWebKitでは、印は効きません。

### クラウド環境でWebKitを入れるとき

ブラウザの配信元 `cdn.playwright.dev` と `playwright.download.prss.microsoft.com` への通信が必要です。許可されていない環境では、WebKitのテストはCIで確かめてください。

## 公開（GitHub Pages）

すべて相対パスなので、`https://<owner>.github.io/audio-loop-player/` のようなプロジェクトサイトでもそのまま動きます。リポジトリの Settings → Pages で、公開するブランチ（例：`main`）とフォルダー `/ (root)` を選びます。配信に必要なのは、`sw.js` の `FILES` にあるファイルと `sw.js`、文字起こし用の `vendor/` と `models/` です。`.mjs` はJavaScript、`.wasm` は `application/wasm` として配信されるようにしてください（GitHub Pagesはそうなっています）。

## 実機で確かめること

自動テストでは確かめられないため、変更の内容に応じて実機で確認してください。

- iPhone Safari・Android Chromeで、端末内のMP3・M4A・WAVを選んで再生できる
- 機内モードでページを開き直して再生できる
- 画面ロック中のロック画面の操作（再生・一時停止・5秒移動）
- マイクの許可と、録音・聞き比べ（「詳しい設定」の中）
- 文字起こし：初回の受け取りと保存、機内モードでの文字起こし、英語・中国語の音声での精度と所要時間、長めの音声（10分ほど）でメモリが足りるか
- ホーム画面に追加したときの起動と保存

## 固定サンプルによる試聴

`voice-previews.js` は `voice-previews/*.mp3` だけを直接再生し、TTS Workerやモデルを起動しません。`text-entry.js` の初期化で一度設定します。言語ごとの一覧を折りたたみ内に出し、声の選択・テキスト・保存教材は変更しません。1つのaudio要素を再利用し、再生Promiseは世代番号で古い結果を無視します。別の声、停止、終了、エラー、折りたたみを閉じる、言語変更、入口変更、生成開始、録音開始、ページ非表示で適切に停止します。

試聴開始のイベントを `practice.js` が受け、練習音声と無音待ちタイマー・聞き比べを止めます。録音中は試聴を開始しません。練習音声を再生すると試聴を止めます。

サンプルはアプリ本体と一緒にキャッシュします。Service Workerは試聴MP3に限り単一のRange要求にも206で応答し、Safariなどが行う先頭バイトの確認をオフラインでも扱えます。モデルのキャッシュとは別なので、音声生成用データを削除しても試聴できます。

サンプルの出所、生成条件、再作成方法は `voice-previews/README.md`、ハッシュは同ディレクトリの `manifest.json` に記録しています。今回はアプリと同世代・同話者の別ONNX配布版から生成しており、アプリのHugging Face固定版との波形の完全一致は確認していません。


## シャドーイングの全文リピート

`LoopPlayer` の `whole` は、A・Bを変更せず0〜durationを繰り返します。区間の終端をポーリングする `ab` と異なり、音声の `ended` イベントから既存の回数・再開処理へ進みます。`practice.js` の `playerSettings` がリピーティングへの変更（無音設定の変更も含む）時に `whole` を `off` に戻し、シャドーイング中は無音を0にします。

全文と区間のリピートは排他です。再生完了後の全文ONは直接のクリック操作内で先頭から再生します。終了時には既存の再生処理につながる「全文をもう一度」も表示します。途中でONにした場合は現在位置から続け、OFFは現在の再生を続けて最後で止まります。初回を含む回数設定は区間リピートと共通です。教材ごとに設定を保存しますが、教材を開いた直後に自動再生はしません。タイマーの破棄・古い教材のdispose・バックグラウンド制限は従来どおりです。


## 音声づくりの待ち時間の短縮

- `synthesize` は新規生成・キャッシュ復元のどちらでも、長さを検証した文を `onClip(clip, index)` に渡す。`text-entry.js` は最初の文をWAVで試聴可能にし、全文の保存・練習画面は完成後に従来どおり開く。自動再生はせず、クリック内で再生する。中止・完了時はURLを解放し、録音・ほかの再生・入口切り替え・非表示で試聴を止める。
- `Mp3StreamEncoder` は1つのlamejsエンコーダーへ文と文間の無音を順に渡す。Workerは1152サンプル未満の端数を次の文へ持ち越し、最後に一度だけflushする。同じPCMなら従来の一括変換とバイト単位で一致する。文ごとのMP3を連結する方式ではない。MP3の遅延補正・128kbps・読み規則・モデルは変更しない。
- 次の文を生成する間にMP3を変換し、次の文ができた時点で前の変換完了を待つ。キャッシュを高速に読める場合も長文全体のPCMをWorkerの待ち行列に積まない。中止でWorkerを破棄し、変換失敗・開始10秒／処理停止3分のタイムアウトはWAVに戻す。
- 文のキャッシュは `coaching-l-tts-clips` v2。`clips` のPCMと別の `usage` ストアにサイズ・最終使用時刻を置き、音声全体を読み出さずに削除対象を決める。旧v1の生成済み文は移行する。他タブで旧DBが開かれている場合はキャッシュなしで生成を続ける。設定のデータ削除は両ストアと生成Workerを解放する。容量上限はPCM部分で、キー・管理情報の分は別途使用する。
- この改善は、MP3変換を最後にまとめて待つ時間と、同じ文の再計算を減らす。未生成の文に対するKokoroの推論時間自体を短縮したものではない。WASMは引き続き1スレッド。端末実機での処理速度は別途確認する。

MP3処理だけを測る再現用スクリプトは、`npm start` の後に `node scripts/benchmark-tts-encoding.mjs` で実行します。既存の英語・中国語の実音声を各20回使い、一括変換時間と、一定間隔で文の音声を渡した場合の最終変換待ち時間を記録します。結果は `test-results/tts-encoding-benchmark.json`。TTSモデルの推論時間や実機での総所要時間を測るスクリプトではありません。


## 音源の読み込みと認識用の前処理

- `openPractice` は `playbackAudio` でMIMEを補い、まずFileのObject URLを直接読み込む。JavaScriptでの全バイト読み取り・コピーを再生開始の前提にしない。形式エラーや1.5秒の読み込み保留時には、従来の `readableAudio` で所有済みのFileを作って再試行する。世代番号で古い読み込みの完了を無視する。端末内への永続保存は引き続き所有済みバイトを使い、外部ファイル提供元への参照を保存しない。
- `storedFile` はIndexedDBのBlob/ArrayBufferから作ったFileを所有済みと印付けし、開くたびの全バイトコピーを省く。波形・文字起こしには必要なデコードが引き続き発生する。
- 保存前のメタデータ確認は初回1.5秒、同じ選択内で保留が分かった後は0.25秒。時間切れを破損とは扱わず、再生確認の案内付きで保存する。形式エラーを確認できたファイルは保存しない。読み込みボタンによる明示的な再試行と、WebKitのBlob保存失敗時のArrayBuffer保存は維持する。
- `speech-input.js` の `speechMono` は通常の平均を維持するが、平均後のエネルギーが最強チャンネルの5%未満になる場合は最強チャンネルを使用し、左右が逆位相の音声が消えるのを防ぐ。
- `normalizeQuietSpeech` は各認識区間のコピーだけを補正。ピーク0.00001以上・0.02未満ならピーク0.2を目標に最大1000倍まで増幅する。通常音量と無音は変更しない。元音声の保存・再生・MP3書き出しには適用しない。モデル、読み取り言語、音声区間の分割規則は維持する。認識結果の固有名詞を置換して見かけの精度を上げる処理はしない。
- 実モデルの比較は `npm start` の後に `node scripts/benchmark-transcription.mjs`。固定した4音声の通常・小音量（0.001倍）・逆位相ステレオについて、変更前334e4eeと変更後を比較し、英語WER／中国語CERを `test-results/transcription-comparison.json` に保存する。通常音声は英語の実録音1つ・中国語の実録音1つ・合成音声2つ。少数の制御された試験であり、実利用全般の精度保証ではない。実モデルを用いる `tests/speech-input.spec.js` はステレオWAVからのデコードを含めて英語・中国語を確認する。

読み込み時間の再現用スクリプトは `node scripts/benchmark-loading.mjs /path/to/audio.mp3`（事前に `npm start`）。指定した音声を検証用ブラウザのIndexedDBへ保存してから、変更前334e4eeと変更後の各5回の再オープンを計測します。出力は `test-results/loading-benchmark.json`。最初のファイル取得・保存時間は測定外で、端末のクラウドストレージからの取得速度を示すものではありません。

## 日本語訳

現在の接続設定は `translation-config.js`。DeepLへの移行実装は `context-translation.js` と `workers/translation/worker.js` にあります。対象の文・前後各1文・コーチング／一般の指定を送り、文脈を含むキーで訳を端末保存します。秘密キーはWorkerだけに置きます。配置と切り替え状況は `workers/translation/README.md` を参照。以下のMyMemoryの記述は移行前の実装記録です。

`translation-ui.js` が文の550ms長押し・右クリック・Shift＋Enter・日本語訳ボタンを受け持つ。通常タップの再生は維持し、10pxを超える移動やスクロールで長押しを中止する。ダイアログを閉じる、教材やスクリプトを変更する、ページを隠す場合は進行中の通信を中止し、古い応答を保存・表示しない。

`translation.js` はMyMemoryのキー不要のGETのみを使い、選んだ文と原文言語だけを送る。音声・メールアドレス・認証情報は送らず、RefererとCookieも送らない。1回500 UTF-8バイト以内へ分け、1文全体で5000バイトを超えたら送信せず説明する。各通信15秒で中止。全区間が成功した場合だけ結果を保存し、失敗・上限到達時の自動再試行や有料の代替サービスはない。サービスの返した文字列は `textContent` で表示する。

翻訳はスクリプトの `translations` に元の文・言語・プロバイダー版と一緒に保存し、教材ごとに最近取得した200件まで。完全に一致する文だけ再利用する。保存容量不足は案内し、通常の再生は継続できる。CSPの `connect-src` に翻訳APIの単一ホストを追加。オフラインでは保存済みの訳だけ利用でき、翻訳画面と利用案内に明記する。

2026-11-11に公式の利用条件（https://mymemory.translated.net/doc/usagelimits.php）で、匿名の無料利用は1日5,000文字までと確認。API仕様では1要求500 UTF-8バイトまで、キーは任意。利用規約（https://mymemory.translated.net/terms-and-conditions）では送信された文章の保存・処理を説明しているため、画面とREADMEにも明記する。APIへのアクセスは機械的に許可されるが、アーカイブのクロール、上限回避、複数段落の一括翻訳等は禁止。本実装は利用者が選んだ1文だけを扱い、全文の自動送信は行わない。実接続・ブラウザ検証の方法と制限はVALIDATION.mdに記録。モックによるテストを、無料条件・実翻訳・Safari実機の検証として扱わない。

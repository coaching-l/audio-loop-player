# Audio-loop：構成とセキュリティ設計

記録日：2026-11-12（日本時間）。調査対象コミット：`278c638a92eb0e91f9565dbb8e30ac42879af865`。

**更新：2026-12-20**。翻訳のログイン（Cloudflare Access、REVIEW SEC-001）を本番に配置した後の状態に合わせて、3・5・6・9章を書き直した（`main` の `d2fc05f` 時点）。各章の【】の印は、その時点の状態を表す。

本書は既存の調査結果をまとめた引き継ぎ資料であり、セキュリティ実装の完了報告ではない。初版は本書と [REVIEW.md](REVIEW.md) の追加のみだった。その後の実装・本番反映は、各PRと [VALIDATION.md](VALIDATION.md) に記録している。

## 1. 状態の読み方と共同開発

- **確認済み**：対象コミットのコード、または先行調査時の実環境で確認した内容。後日の設定変更まで保証するものではない。
- **導入予定（設計案）**：推奨案。未実装であり、採用・設定値・公開には承認が必要。
- **未確認**：権限や情報が足りず確定していない事項。

| 担当 | 役割 |
| --- | --- |
| Codex | 現状調査・技術分析、セキュリティ監査、バグ発見・原因分析、Claude Codeの実装の独立レビュー、修正後の再検証 |
| Claude Code | 機能設計・詳細設計、コード実装、UI・UX改善、バグ修正、テストの作成・実行 |
| リポジトリ管理者（利用者） | 設計・費用・本番変更の承認、必要な管理画面設定、GitHub上での手動マージ |

両者は作業開始時に本書、[REVIEW.md](REVIEW.md)、[CLAUDE.md](CLAUDE.md)、[AGENTS.md](AGENTS.md)、[DEVELOPMENT.md](DEVELOPMENT.md) を読む。必要に応じて役割は変更できるが、担当と範囲をPRに記録する。実装PRにはレビュー管理番号、検証結果、未確認事項を記載する。実装担当の自己検証とCodexの独立検証を分け、証拠のない項目を「完了」にしない。

### 共通のGitHub開発・承認フロー

1. コード・文書の変更は最新の `main` から専用ブランチを作成して行う。`main` を直接編集・コミット・プッシュしない。既存PRの修正はその専用ブランチで続ける。
2. 実装担当AIが変更に応じたテストを作成・実行し、コミット・プッシュ後に `main` 向けPRを作成する。PRには目的、変更範囲、検証結果、リスク、本番・保存データへの影響を記録する。
3. PR作成後はその作業を停止し、原則Codexの独立レビューと管理者の確認を待つ。問題は原則Claude Codeが修正し、必要に応じて再レビューする。自分の実装を独立レビュー済みとは扱わない。
4. **`main` へのマージは管理者がGitHub上で手動実施する。Codex・Claude Codeはマージを絶対に実行しない。自動マージの有効化や制限の回避も行わない。** マージ依頼を受けた場合も管理者の手動操作を案内する。
5. PRを作成できなければ、ブランチ名、コミットID、PR作成用URL、理由と未完了作業を報告する。直接の `main` 反映で代用しない。

管理者はマージ前に差分、独立レビュー、テスト結果、未解決事項、本番への影響を確認する。`main` へのマージでGitHub Pagesの自動デプロイが動く可能性がある。本番デプロイ、Cloudflare・GitHub Pages等の本番設定変更、有料サービスの契約変更は事前承認が必要であり、その承認もAIによるマージ禁止を解除しない。文書上のルールとGitHubのブランチ保護設定は別であり、今回設定変更は行わない。

## 2. 目的と主要機能【確認済み】

英語・中国語の素材を使って、シャドーイングやリピーティングを行う日本語UIのWebアプリ。入口は「テキストから始める」「音源から始める」の2つで、同じ練習画面につながる。

- 端末の音源選択、ドラッグ＆ドロップ、教材保存（現在の上限20件）。
- 再生・移動、A–B区間指定、速度変更、回数・無音時間・全文リピート。
- スクリプト表示・編集、音声生成、文字起こし、録音して聞き比べ、MP3書き出し。
- 選択文の日本語訳。対象文と前後各1文、一般／コーチングの指定を使う。
- 保存済み教材・訳・必要なキャッシュによるオフライン練習。新規の外部翻訳はオンラインでのみ利用可能。

再生・音声生成・文字起こしはブラウザ内で実行する。音声生成等のモデルは初回取得が必要。翻訳はテキストを外部送信するが、音声や教材全文を自動送信する処理ではない。

## 3. 公開構成と翻訳経路【確認済み】

```text
GitHub coaching-l/audio-loop-player（main）
  └─ GitHub Pages の pages-build-deployment
       └─ https://tools.coaching-l.net/audio-loop-player/
            ├─ ログイン：auth-client.js が小窓で開く
            │    https://coaching-l-translation.hitch1126.workers.dev/auth/handoff
            │      └─ Cloudflare Access（このパスだけ保護。メールのワンタイムPIN）
            │           └─ Workerが署名付きトークンを検証し、postMessageでアプリへ渡す
            └─ 翻訳：context-translation.js
                 └─ POST https://coaching-l-translation.hitch1126.workers.dev/translate
                      （Authorization: Bearer <Accessのトークン>）
                      └─ Cloudflare Worker（サーバー側。要求ごとにトークンを検証）
                           └─ POST https://api-free.deepl.com/v2/translate
```

GitHub Pagesでリポジトリルートの静的HTML/CSS/JavaScriptを公開する。アプリ用のビルド工程や独立した `dist` はない。`.github/workflows/test.yml` はテスト用で、Pagesのデプロイとは別。公開ファイルと調査対象コミットの一致を先行調査で確認した。

Cloudflare Workerの確認できた役割は翻訳の中継と制限処理。サイト全体のホスティングやドメインのDNS管理をCloudflareが担当しているとは断定しない。

| 対象 | 根拠・役割 |
| --- | --- |
| [translation-config.js](translation-config.js) | 公開Workerの接続先。秘密情報を含まない |
| [context-translation.js](context-translation.js) | 未ログイン・401・403の扱い、15秒の待ち時間、文脈を含む訳キャッシュキー |
| [auth-client.js](auth-client.js) | ログインの小窓、トークンはメモリだけ（端末に保存しない）、`Authorization` ヘッダーで送信、`credentials: "omit"` |
| [translation-ui.js](translation-ui.js) | 長押し等で翻訳表示、教材変更等で通信中止、端末保存 |
| [workers/translation/worker.js](workers/translation/worker.js) | ログインの受け渡し（`/auth/handoff`）、トークンの検証、制限、DeepL接続、12秒で上流通信を中止 |
| [workers/translation/wrangler.jsonc](workers/translation/wrangler.jsonc) | 配置用設定、安全側の既定値 `ENABLED=false` |
| [workers/translation/README.md](workers/translation/README.md) | 配置・実接続の既存記録 |

先行調査の実環境では `ENABLED=true`、`workers.dev` 公開有効、プレビューURL無効だった。リポジトリの `false` と区別する。本番のWorkerには、ログイン用の変数 `TEAM_DOMAIN`・`ACCESS_AUD` を管理者が設定している（値は記録しない）。再配置時に既定値を無断で有効化しない。

旧MyMemory実装は残っているが、現在の接続先はDeepL Worker。接続先が空の場合の旧経路であり、DeepL失敗時に自動で切り替える方式ではない。

## 4. APIキーと保存データ【確認済み／範囲限定】

DeepLキーはWorkerの `DEEPL_API_KEY` シークレットに保存する。実環境の設定メタデータでは `secret_text` を確認し、値は取得・記録していない。WorkerだけがDeepL向けAuthorizationヘッダーを作り、ブラウザには訳と固定されたエラー情報を返す。上流のリダイレクトは追跡せず、キーの別ホストへの転送を防いでいる。

ローカルの秘密設定ファイル（`.env`・`.dev.vars` など）、秘密鍵のファイル、Wranglerの作業フォルダは `.gitignore` で除外している（REVIEW SEC-005）。値のないサンプルだけを管理する。

開発環境の `CONTEXT_CF_API_TOKEN` と `CONTEXT_DEEPL_API_KEY` は、開発操作用のHTTPシークレット。Workerのシークレットとは別物で、自動的には移らない。秘密値をコード、Git、ブラウザ資産、ログ、チャットへ記録しない。将来のAPIキーもサーバー側のシークレットで管理する。

現行ファイル・公開資産・取得できたGit履歴から、実キーの露出は発見されなかった。ただし完全な非漏洩保証ではない。検査方法、除外対象、再発行が必要となる条件は [REVIEW.md の監査記録](REVIEW.md#監査記録問題が認められなかった範囲と限界) を参照。

| 保存先 | 内容 |
| --- | --- |
| IndexedDB `coaching-l-audio-library` | 読み込んだ音源、生成音声など教材の音声 |
| IndexedDB `coaching-l-tts-clips` | 文ごとの生成音声キャッシュ（最大48MiB・256文） |
| localStorage `kotonoha.audio.v1` | 練習設定・再生位置等 |
| localStorage `kotonoha.transcript.v1:<素材のキー>` | スクリプト、素材ごとの翻訳キャッシュ（最近200件まで） |
| その他の `kotonoha.*` localStorage | 言語、入口、入力途中のテキストや声など |
| Service Worker／Cache Storage | アプリ本体、モデル・実行用ファイル等 |

保存は端末・ブラウザ・オリジン（スキーム／ホスト／ポート）に依存し、端末間同期ではない。ログインを追加しても保存データが自動的にクラウドやユーザー別へ移ることはない。同一ブラウザを複数人で使う場合の教材分離は別途設計が必要。

公開URL・オリジンの変更、ストレージ初期化、教材の移行は今回行わない。ホスト変更が必要になった場合は既存保存データがそのまま見えなくなる可能性を事前に説明し、移行方法の承認を得る。

## 5. 現在の制限と認証【確認済み】

| 制御 | 現状 |
| --- | --- |
| ログイン・API認可 | Accessの署名付きトークンを、翻訳の要求（`POST /translate`）ごとに検証（署名・発行元・対象アプリ・期限・利用者のトークン・停止リスト `BLOCKED_EMAILS`）。通らなければ401／403で、回数制限もDeepLも使わない。2026-12-20から本番 |
| Origin／CORS | `https://tools.coaching-l.net` と一致する要求を許可。本人確認ではなく、上の検証に加える防御 |
| エンドポイント・方法 | `GET /auth/handoff`（ログインの受け渡し。Accessが付けたJWTを検証）、`OPTIONS /translate`（事前確認。許可Originだけに204、本人確認なし）、`POST /translate`（翻訳。Bearerトークンを検証） |
| 機能停止 | `ENABLED`、キー、制限バインディング、ログインの設定（`TEAM_DOMAIN`・`ACCESS_AUD`）が欠ける場合、公開鍵を取得できない場合は503 |
| 短時間制限 | IPアドレスをキーに10要求／60秒（ログインの確認の後）。Cloudflare拠点単位であり、利用者別・全世界の厳密な総量上限ではない |
| 入力 | 本文24,000バイト以内。対象文・前文・後文は各1,500コードポイント以内。言語と文脈指定は許可値に限定 |
| 応答 | 訳の長さを検査。DeepLの429／456ではエラーを返す |
| ユーザー別／月間予算 | 未実装。OpenAI／Claudeの出力トークン制限も未実装（両API自体が未接続） |

先行調査（2026-11-12）では、ログイン情報なしでも許可Originヘッダーを付けた少量の直接要求が200となった（SEC-001）。ログインの配置後（2026-12-20）、同じ条件の要求が401 `unauthenticated` になることをCodexが本番で直接確認した。大量負荷試験は実施していない。

DeepLの当該アカウントは、調査時点ではDeveloperの**1回限り100万文字クレジット**。旧API Freeの「毎月50万文字」と混同しない。契約の期限、使い切った後の扱い、課金設定は公開前に再確認する。

## 6. Cloudflare Accessによるログイン【本番配置済み（2026-12-20）】

独自のパスワード管理を作らず、AccessのメールによるワンタイムPINを使う。誰がログインできるかは、Accessのポリシー（招待したメールアドレスの一覧）だけで管理する。メールドメイン全体や全員を許可するポリシーは使わない。

### 採用した方式

アプリ（`tools.coaching-l.net`）とAPI（`*.workers.dev`）は別のサイトのため、AccessのCookieは第三者Cookieとなり、Safariでは送られない見込みだった。そこで、DNSや公開URLを変えずに、次の方式にした（[workers/auth-poc/](workers/auth-poc/README.md) で検証し、iPhoneのSafariで確認）。

1. アプリの「ログイン」で、Workerの `/auth/handoff` を小窓で開く。Accessのアプリ（`audio-loop-translation`、ワンタイムPIN、セッション1週間）が保護するのは `<翻訳Worker>/auth/*` だけ。
2. Accessがログインさせ、署名したトークン（JWT）を `Cf-Access-Jwt-Assertion` ヘッダーで付ける。Workerはそれを検証し、`ALLOWED_ORIGIN` だけに `postMessage` で渡す（URLには載せない。拒否された人にはトークンを渡さず、拒否だけを伝える）。
3. アプリはトークンをメモリだけに持ち、`/translate` に `Authorization: Bearer` で送る。Workerは要求ごとに、公開鍵による署名・発行元・対象アプリ・期限・利用者のトークン（サービストークンは不可）・停止リストを検証する。
4. 独自のトークンは作らない。`ctx.access` は、Accessを直接通る要求でしか使えないため使わない。

### 守りの考え方

- 未認証・権限不足のときは、回数制限や外部APIを使う前に拒否する。設定の不足、公開鍵の取得失敗などで確かめられないときも、許可に倒さない（503）。
- `/translate` はAccessの保護の外にある（Cookieが届かないため）が、翻訳の要求（POST）は現行版のWorker自身がトークンを検証する。事前確認（OPTIONS）は許可Originだけに応え、翻訳はしない。
- WorkerのバージョンURL（プレビュー）は、各バージョンのコードと設定で動く。ログインを入れる前のバージョンには本人確認がないため、そのURLが使える状態だと未認証の経路になりうる。2026-12-20に、プレビューURLが無効であることを管理者が確認した（REVIEW VERIFY-001）。有効にするときは先に影響を確かめる。
- 停止：Accessのポリシーから外しても、発行済みのトークンは期限（最長1週間）まで有効。すぐに止めたい人は `BLOCKED_EMAILS` に入れる。全員を止めるときは `ENABLED=false`。
- Service Workerは、別のオリジン（Worker）への要求をキャッシュしない（`sw.js` は同じオリジンだけを扱う）。保存済みの訳はオフラインでも表示し、新しい翻訳だけをオンラインとログインの対象にする。教材・保存データはログインと関係なく端末に残る（ログインしても、端末間の同期や利用者別の分離にはならない）。
- アプリが受け取ったトークンはメモリだけで扱い、ページを開き直すと消える。Cloudflare Access自身はログインにCookieを使い、そのセッション（1週間）はブラウザに残る場合がある（次の「ログイン」でPINが要らないのはこのため）。自動テストで確かめたのは、モック環境でのアプリ側の保存領域だけ。
- ログアウトの機能は付けていない。共用の端末で使う人が出てきたら、Accessのセッションも消すログアウトを検討する。

### 残る注意

- GitHub Pagesの静的ファイルは誰でも読める。保護しているのはAPIの利用で、公開コードを非公開にしたわけではない。
- 利用者別・全体の使用量の上限はまだない（7章、REVIEW SEC-002）。

## 7. 利用量と予算の設計【導入予定】

Cloudflare Durable ObjectsのSQLiteを使い、利用量の台帳を1か所で整合性を保って更新する案。単なるWorkerメモリや、反映が遅れるKVのカウンターを厳密な予算管理に使わない。

| 制限 | サーバー側での方針 |
| --- | --- |
| ユーザー別 | 短時間・日次・月次の回数／文字数／費用。数値は利用者と合意して設定 |
| 入出力 | 対象文と文脈を含む入力上限。将来のAIモデルと最大出力トークン数はサーバーの許可リストに固定 |
| 全体予算 | アプリ別およびサービス横断の月間予算。通貨・整数単位・集計月のタイムゾーンを明示 |
| 同時アクセス | 外部送信前に最大見込み費用を原子的に予約。使用済み＋予約済みが上限を超える場合は拒否 |
| 精算・障害 | 応答後に実利用量で精算。タイムアウトなど課金有無が不明な要求の予約は即返金せず、保守的に保持して照合 |
| 重複要求 | ユーザーと要求内容に結び付く一意な要求IDを使い、連打・再送・同時処理で重複課金させない |
| 台帳停止 | 台帳や認証を確認できなければ、新規外部API呼び出しを停止 |

文字数課金のDeepLとトークン課金のAIは別に計量する。将来のモデルは入力・出力双方の最大料金を予約できるものに限定し、追加の課金要素も含める。未知のモデル・価格は拒否する。契約価格、無料クレジット、料金表の版を管理し、使用量アラートだけに依存しない。

料金改定、別システムによる同じキーの利用、通信障害、Cloudflare自体の料金等まで完全に防げるとは保証しない。専用キー・予算の余裕幅・提供会社の制限を併用し、アプリ台帳と提供会社の使用量を照合する。

利用ログには日時、検証済みユーザーの内部ID、アプリ、サービス／モデル、文字数・トークン数、推定料金、結果・固定エラーコード、要求IDを記録する案。本文・APIキー・Cookie・JWTは保存しない。閲覧は管理者のみ。詳細ログの保持は30日を案とし、月次集計・予約記録の保持期間は会計整合性と併せて決める。

## 8. 将来拡張・費用・変更範囲【導入予定／一部未確認】

2026-12-20時点で、ログイン（Workerの認証、翻訳画面のログイン、CSP・Service Workerの扱い）と秘密ファイルのGit除外は済んでいる（3・5・6章、REVIEW SEC-001・SEC-005）。今後の中心は、利用量と予算の管理（7章、SEC-002・SEC-004）と、その後の外部APIの追加。

DeepL／OpenAI／Claudeは共通の認証・認可・台帳の後ろに接続アダプターを置く。アプリIDとエンジンはサーバーが許可を確認する。将来の画面上の選択だけで任意のモデルや料金上限を指定できるようにはしない。OpenAI／Claudeは未接続。接続は、利用量と予算の管理（SEC-002）を入れた後に、費用と上限を承認いただいてから行う。

将来の辞書・単語帳・文法・Speakingアプリでも同じID・権限・台帳を再利用できる形を目指すが、新規アプリは作らない。さくらインターネットへの統合は将来検討であり、現在の配置先ではない。

固定費0円で始められる構成を目標とする。Workers FreeとSQLite形式のDurable Objectsには無料枠があるが、CPU・要求数・保存量等の上限がある。Accessの契約条件・利用可能人数・実アカウントのプランは未確認。Workers有料プランは公式資料上月額最低5米ドルだが、自動的に契約変更しない。DeepLのクレジット消費は継続する。導入時の最新料金を確認する。

これから予定する変更は、Workerの台帳（利用量・予算・監査記録）、上限に達したときの画面の案内、外部APIの接続アダプター、関連テストと文書。音源再生・区間リピート・速度・生成・文字起こしの中核処理や既存DB形式は原則変更しない。

## 9. 実装の順序と完了条件【ログインは完了、利用量の管理は未着手】

ログイン（SEC-001）は、検証用Worker（PR #30〜#35）→ 本番への組み込み（PR #36）→ 本番の確認（PR #37）の順で完了した。次は利用量と予算の管理（7章、SEC-002・SEC-004）。OpenAI・Claudeなど従量課金のAPIをつなぐ前に必要。

1. 利用者が上限の数値（1人あたり・全体・期間）と、上限に達したときの動作を決める。
2. 詳細設計を承認いただいた後、専用ブランチで台帳（Durable Objects）と上限を実装し、モックでテストする（外部APIの費用なし）。
3. 上限直前、日／月替わり、同時要求、同じ要求ID、タイムアウト、台帳の障害で、外部APIへの送信数と台帳が一致し、上限を超えないことを確かめる。拒否のときの外部API呼び出しは0回。
4. オフライン起動、既存教材、再生・練習・生成・文字起こし・翻訳キャッシュを回帰検証する。実機とブラウザの模擬試験を分けて記録する。
5. Claude Codeがコミット・プッシュ・PR作成、Codexが独立検証、管理者が最終確認してGitHub上で手動マージする。AIはマージしない。本番の設定は、手順・影響・止め方を示し、承認を得てから管理者が行う。切り戻しで未認証のAPIを再公開しない。

## 10. 根拠資料

先行調査で参照した公式資料。仕様・価格は導入時に再確認する。

- [Cloudflare Access：メールのワンタイムPIN](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/)
- [WorkersとAccessの統合](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
- [Access JWTの検証](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
- [公開アプリへのAccess適用条件](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)
- [Workers料金](https://developers.cloudflare.com/workers/platform/pricing/)
- [Durable Objects料金](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [既存の検証記録](VALIDATION.md)、[公開Workerの実接続記録](validation/deepl-worker-2026-11-11.json)

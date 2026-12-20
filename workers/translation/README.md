# 文脈付きDeepL翻訳

英語・中国語8例の実API比較で改善を確認。実応答は `research/coaching-translation/deepl-context-2026-11-11.json`。仮の前後文を用いた小規模評価で、精度保証ではない。「具体的に」の重複や「理想」の補足などは残る。

今回のアカウントはDeveloperの1回限り100万文字クレジット。利用量APIで上限1,000,000、比較前0、比較後242文字を確認。月50万文字が補充される旧API Freeとして案内しない。期限と使い切った後の契約条件はアカウント画面で確認する。無料クレジットを使い切ったら翻訳を停止し、有料契約へ変更しない。

## ログイン（Cloudflare Access）

翻訳は、招待された人がログインしたときだけ使える。仕組みは [workers/auth-poc/](../auth-poc/README.md) で検証し、iPhoneのSafariで確かめた方式。

- 誰がログインできるかは、Accessのアプリ（`<このWorkerのホスト>/auth/*` だけを保護）のポリシーで管理する（メールアドレスを1件ずつ追加）。Workerの側には許可一覧を置かない。
- アプリは翻訳ダイアログの「ログイン」から小窓で `/auth/handoff` を開く。AccessがメールPINでログインさせ、署名したトークン（JWT）を付けて要求を通す。Workerはそれを検証し、アプリ（`ALLOWED_ORIGIN` だけ）へ `postMessage` で渡す。トークンはアプリのメモリだけに持ち、端末に保存しない（ページを開き直すと、もう一度「ログイン」を押す。Accessのセッション中は確認コード不要）。
- `/translate` は要求ごとに `Authorization: Bearer <トークン>` を検証する：Accessの公開鍵による署名、発行元（`TEAM_DOMAIN`）、対象アプリ（`ACCESS_AUD`）、期限、利用者のトークンであること（サービストークンは不可）、`BLOCKED_EMAILS` に入っていないこと。通らなければ401／403で、DeepLは呼ばない。IPごとの回数制限も、ログインの確認の後に行う（未ログインの要求で他の人の枠を使い切れない）。
- 変数：`TEAM_DOMAIN`（例 `https://<チーム名>.cloudflareaccess.com`、末尾の `/` なし）、`ACCESS_AUD`（Accessのアプリの「Application Audience (AUD) Tag」、64文字）。どちらかが空・不正なら503で、翻訳しない。`BLOCKED_EMAILS`（カンマ区切り、任意）：すぐに止めたい人。Accessのポリシーから外しても、その人のセッション（最長7日の予定）が切れるまではトークンが有効なため、急ぐときはここに書く。
- 公開鍵の取得に失敗したときは503（60秒は取り直さない）。

## 配置

### 初めて配置するとき

1. Workers FreeのCloudflareアカウントで、このディレクトリの `wrangler.jsonc` を使い `npx wrangler deploy`。初期状態は `ENABLED=false`。
2. Cloudflareの当該Workerの設定で、シークレット `DEEPL_API_KEY` にDeepLキーを登録する。開発環境のHTTPシークレットは自動ではWorkerへ移らない。キーをGitHub・ブラウザ資産・チャットへ記載しない。
3. レート制限バインディング `TRANSLATION_RATE` が10要求/60秒で配置されていることを確認。これはIP・Cloudflare拠点単位であり、認証やアカウント全体の課金制限ではない。CORSも認証ではない。DeepL側の無料契約の上限が総消費の上限となる。無料クレジット後に有料へ自動移行する契約では有効化しない。
4. Accessで、このWorkerの `/auth/*` だけを保護するself-hostedアプリを作り（ログイン方法はワンタイムPIN、ポリシーで利用者のメールを許可、セッション7日）、その「Application Audience (AUD) Tag」を控える。Worker全体をAccessで保護する設定（Protect this Worker behind Access）は使わない（`/translate` に届かなくなる）。
5. 変数 `TEAM_DOMAIN`・`ACCESS_AUD` を設定する（どちらかが空なら503で翻訳しない）。`BLOCKED_EMAILS` は空のまま。
6. `ENABLED=true` に変更し、未ログインの `/translate` が401になること、アプリでログインして翻訳できること、上限時の停止を確認する。
7. ルートの `translation-config.js` の `CONTEXT_TRANSLATION_URL` に正確なWorkerのHTTPS URL（末尾 `/translate`）を設定。`index.html` のCSP `connect-src` にそのホストだけを追加する。`npm run bump-shell` と翻訳・リリーステストの後にアプリを公開する。

### 今回の更新（ログインなしで動いている今のWorkerに、ログインを入れる）

古いアプリにはログインの機能がなく、新しいアプリは古いWorkerではログインできない。上の手順6・7の順では確かめられないため、次の順にする（VALIDATION.mdの「切り替えの順序」と同じ）。

1. 上の手順4のAccessのアプリを作り、AUDを控える。
2. PRのレビューで問題がなくなった後、管理者がPRの最終版の `worker.js` をWorkerに貼り、`TEAM_DOMAIN`・`ACCESS_AUD` を設定する（`ENABLED` は `true` のまま、`BLOCKED_EMAILS` は空）。
3. 未ログインの `/translate` が401になることを確かめる。
4. 続けて管理者がGitHubでPRをマージする。
5. アプリが新しい版になった後、iPhone・パソコンでログインして翻訳できることを確かめる。

2から、利用者のアプリが新しい版になるまでは、古いアプリからの翻訳が失敗する。

未設定時は従来のMyMemoryを使う。有効化後の失敗時にMyMemoryや有料APIへ自動で切り替えない。Workerは有効化済み。DeepLキー登録・公開接続URL設定・英語中国語の実接続を確認済み。

## 動作とデータ

送信は利用者が翻訳を開いた時だけ。選んだ文と前後各1文（各最大1500文字）、言語、一般／コーチングの指定をCloudflare経由でDeepLへ送る。音声・教材全文は送らない。DeepLの `context` を利用し、追加のカスタム指示は今回未検証のため使わない。

サービスのデータ取り扱いはDeepLの契約に従う。独自の本文ログや共有翻訳キャッシュは作らない。Worker観測ログは設定上無効。APIキーはWorker内に保持し、エラー本文・認証情報を利用者へ返さない。Cookieは利用しない。プライバシー説明は有効化後の翻訳画面に表示する。

端末の訳キャッシュは原文・前後文・文脈・言語・プロバイダー版を含めて一致を判定する。古いMyMemory訳をDeepL訳として再利用しない。端末に保存済みの訳はオフラインでも利用できる。教材切り替え・ダイアログ閉鎖時は通信を中止し、古い応答を保存しない。

検証：`npx playwright test tests/translation-worker.spec.js tests/context-translation.spec.js tests/translation.spec.js tests/release.spec.js --project=chromium`（Workerのテストは以前の `tests/context-translation.node.mjs` から移し、CIで動くようにした）。実APIで精度を評価した結果と、モックによる実装テストは区別する。

## ログインの配置（2026-12-20）

今回の更新の手順で、管理者が本番に配置した。Accessのアプリ `audio-loop-translation`（`/auth/*` だけ、ワンタイムPIN、セッション1週間）。iPhoneとパソコンでログインと翻訳を確認。認証なしの `/translate` が401になることを、Codexが本番で直接確認（翻訳文なし）。詳しくは VALIDATION.md の「翻訳にログインを組み込む」。

## 検証・配置状況（2026-11-11）

Workerは `https://coaching-l-translation.hitch1126.workers.dev/translate` で有効。キーを保持したまま更新し、公開URLから英語・中国語の実翻訳を確認した。証拠は `validation/deepl-worker-2026-11-11.json`。残量消費を抑えるため、公開Workerの実翻訳確認は各言語1例とした。

Workersのfetchはredirect:errorを受け付けないため、redirect:manualで3xxをエラーとして扱い、キーを別ホストへ転送しない。公開エラーは固定コードとHTTPステータスのみで、APIの本文・秘密値を含めない。前後の空白を除去してキーを使う。

Nodeのサーバー検証と、PC・Android想定のChromiumで翻訳・オフライン再表示・更新ファイルの整合性を検証。ブラウザテストのAPI応答はモック、公開Workerの実接続はcurlで別途確認。Safari・Android実機は今回未確認。wrangler設定のENABLED=falseは、再配置時に明示的な有効化を要求するための既定値。

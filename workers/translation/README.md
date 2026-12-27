# 文脈付き翻訳（DeepL／Claude／OpenAI）

翻訳に使うサービスは、管理者が変数 `TRANSLATION_ENGINE`（`deepl`・`anthropic`・`openai`）で選んだ1つだけ。自動では切り替えない。利用量と予算の仕組みは下の「利用量と予算（台帳）」と ARCHITECTURE 7章。以下のDeepLの説明は、DeepLを選んだときのもの。

英語・中国語8例の実API比較で改善を確認。実応答は `research/coaching-translation/deepl-context-2026-11-11.json`。仮の前後文を用いた小規模評価で、精度保証ではない。「具体的に」の重複や「理想」の補足などは残る。

今回のアカウントはDeveloperの1回限り100万文字クレジット。利用量APIで上限1,000,000、比較前0、比較後242文字を確認。月50万文字が補充される旧API Freeとして案内しない。期限と使い切った後の契約条件はアカウント画面で確認する。無料クレジットを使い切ったら翻訳を停止し、有料契約へ変更しない。

## ログイン（Cloudflare Access）

翻訳は、招待された人がログインしたときだけ使える。仕組みは [workers/auth-poc/](../auth-poc/README.md) で検証し、iPhoneのSafariで確かめた方式。

- 誰がログインできるかは、Accessのアプリ（`<このWorkerのホスト>/auth/*` だけを保護）のポリシーで管理する（メールアドレスを1件ずつ追加）。Workerの側には許可一覧を置かない。
- アプリは翻訳ダイアログの「ログイン」から小窓で `/auth/handoff` を開く。AccessがメールPINでログインさせ、署名したトークン（JWT）を付けて要求を通す。Workerはそれを検証し、アプリ（`ALLOWED_ORIGIN` だけ）へ `postMessage` で渡す。トークンはアプリのメモリだけに持ち、端末に保存しない（ページを開き直すと、もう一度「ログイン」を押す。Accessのセッション中は確認コード不要）。
- `/v2/translate` は要求ごとに `Authorization: Bearer <トークン>` を検証する：Accessの公開鍵による署名、発行元（`TEAM_DOMAIN`）、対象アプリ（`ACCESS_AUD`）、期限、利用者のトークンであること（サービストークンは不可）、`BLOCKED_EMAILS` に入っていないこと。通らなければ401／403で、DeepLは呼ばない。IPごとの回数制限も、ログインの確認の後に行う（未ログインの要求で他の人の枠を使い切れない）。
- 変数：`TEAM_DOMAIN`（例 `https://<チーム名>.cloudflareaccess.com`、末尾の `/` なし）、`ACCESS_AUD`（Accessのアプリの「Application Audience (AUD) Tag」、64文字）。どちらかが空・不正なら503で、翻訳しない。`BLOCKED_EMAILS`（カンマ区切り、任意）：すぐに止めたい人。Accessのポリシーから外しても、その人のセッション（最長7日の予定）が切れるまではトークンが有効なため、急ぐときはここに書く。
- 公開鍵の取得に失敗したときは503（60秒は取り直さない）。

## 配置

### 初めて配置するとき

1. Workers FreeのCloudflareアカウントで、このディレクトリの `wrangler.jsonc` を使い `npx wrangler deploy`。初期状態は `ENABLED=false`。
2. Cloudflareの当該Workerの設定で、シークレット `DEEPL_API_KEY` にDeepLキーを登録する。開発環境のHTTPシークレットは自動ではWorkerへ移らない。キーをGitHub・ブラウザ資産・チャットへ記載しない。
3. レート制限バインディング `TRANSLATION_RATE` が10要求/60秒で配置されていることを確認。これはIP・Cloudflare拠点単位であり、認証やアカウント全体の課金制限ではない。CORSも認証ではない。DeepL側の無料契約の上限が総消費の上限となる。無料クレジット後に有料へ自動移行する契約では有効化しない。
4. Accessで、このWorkerの `/auth/*` だけを保護するself-hostedアプリを作り（ログイン方法はワンタイムPIN、ポリシーで利用者のメールを許可、セッション7日）、その「Application Audience (AUD) Tag」を控える。Worker全体をAccessで保護する設定（Protect this Worker behind Access）は使わない（`/v2/translate` に届かなくなる）。
5. 変数 `TEAM_DOMAIN`・`ACCESS_AUD` を設定する（どちらかが空なら503で翻訳しない）。`BLOCKED_EMAILS` は空のまま。
6. 下の「利用量と予算（台帳）」の配置の1〜3（台帳・定期実行・変数）を済ませてから、`ENABLED=true` に変更し、未ログインの `/v2/translate` が401になること、アプリでログインして翻訳できること、上限時の停止を確認する。
7. ルートの `translation-config.js` の `CONTEXT_TRANSLATION_URL` に正確なWorkerのHTTPS URL（末尾 `/v2/translate`）を設定。`index.html` のCSP `connect-src` にそのホストだけを追加する。`npm run bump-shell` と翻訳・リリーステストの後にアプリを公開する。

### 過去の更新（2026-12-20に完了）：ログインなしで動いていたWorkerに、ログインを入れる

この節は記録として残す。当時の入口は `/translate`。今の版では `/translate` は404で、確認は下の「利用量と予算（台帳）」の配置の手順で行う。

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

## 利用量と予算（台帳）【本番配置済み（2026-12-24）】

設計は ARCHITECTURE 7章（PR #39で承認）。このWorkerの版から、翻訳の入口は `POST /v2/translate` だけで、古い `/translate` は404。

- **台帳**：D1のデータベースをバインディング `LEDGER` でつなぐ。表とトリガーは、Workerが最初の要求（と定期実行）で作る（`worker.js` の `SCHEMA`）。管理者がSQLを貼る必要はない。つながっていない・読み書きできないときは、DeepLも含めて翻訳しない（503）。
- **上限**：変数 `DAILY_LIMIT_PER_USER`（1人1日の回数、50）、`MONTHLY_BUDGET_MICRO_USD`（月の予算、100万分の1米ドル単位、1,500,000＝1.5米ドル）。日と月は日本時間。DeepLも回数を数える（費用は0）。
- **送信先の確認**：アプリは利用者が承認したサービス名と、翻訳ごとの要求ID（UUID v7）を送る。`TRANSLATION_ENGINE` と違えば409で、送らない（拒否として記録し、回数には数えない）。同じIDの2回目は409で、最初の明細の `repeats` に数える。IDの時刻が10分以上ずれていれば400。
- **有料のサービス**：送る前に最大の費用を予約し、応答のトークン数で精算する。有料の要求は全体で同時に1件まで（2件目は「混み合っています」）。上流の通信は12秒で中止し、結果は「不明」（回数と最大の費用に数えたまま）。実額が予約を超えたとき、台帳が使えなかったとき、有料の要求が60秒を過ぎても処理中のまま（Workerが途中で止まった、結果を書けなかった）のときは、台帳の表 `flags` に `paid_stop` が付き、有料の送信が止まる（DeepLは止まらない）。再開の手順（管理者）。実際の費用を台帳に入れてから再開する（入れずに再開すると、台帳には予約額しか残らず、予算を超えていても有料の要求が通る。PR #40のCodexのレビューで確認）：
  1. 提供会社の管理画面で、実際の使用量（金額）を確かめる。
  2. 台帳の `requests` で、状態が `pending`・`unknown` の有料の行と照らし合わせる。
  3. 実額が分かった行は、1行ずつその金額で精算する：`UPDATE requests SET state = 'settled', actual = <実額（100万分の1米ドル、切り上げ）> WHERE user_id = '<利用者>' AND request_id = '<要求ID>' AND paid = 1 AND state IN ('pending', 'unknown') RETURNING user_id, request_id`。表は利用者と要求IDの組で1行が決まるため、両方を指定する（要求IDだけでは、別の利用者の行まで変わり得る。PR #40のCodexのレビュー）。返ってきた行がちょうど1行であることを確かめてから次へ進む（0行や2行以上なら、条件を見直す）。月の集計（`months`・`user_months`）はトリガーが実額に直す（予約より多ければ止める印も付く）。
  4. `months` の今月の `cost` が、提供会社の今月の使用量（このアプリのキーの分）以上になっていることを確かめる。
  5. 有料の要求に `pending`・`unknown` の行が1件でも残っている間は、**再開しない**（`paid_stop` を消さない）。すべての行を実額で精算し、手順4の月の合計を確かめてから再開する。
  6. 安全を確かめてから、表 `flags` の `paid_stop` の行を消す。処理中（`pending`）の有料の行が残っていると、次の有料の要求でまた印が付く。
  7. 有料の翻訳が1回正常にでき、`requests` に精算済みの行が増えることを確かめる。
- **記録**：表 `requests`（明細）に、日時・利用者（Accessの `iss|sub`）・サービス・モデル・文字数・トークン数・予約額・実額・状態・決まったコード・要求ID。本文・メールアドレス・キー・トークンは入れない。集計は `user_days`・`user_months`・`months`。
- **定期実行**（Cron Triggers、毎日1回）：60秒を過ぎた処理中の要求を「不明」にし（有料なら止める印も付ける）、明細と日別の集計は30日、月別の集計は13か月を過ぎたら消す。有料の処理中・不明の明細と、その月の集計は残す。行の数によらず、決まった数の文で行う（D1の無料プランの1回の実行の上限、問い合わせ50回に収まる）。
- **Claude**：Claude Haiku 5.5（`claude-haiku-5-5`）。考える処理（thinking）は無効、effortは低、最大出力2,048トークン。キーはシークレット `ANTHROPIC_API_KEY`。
- **OpenAI**：最も安い現行モデルと料金を確かめていないため、モデルを空にしてある。選んでも503。

### 配置（管理者が、承認のうえで行う）

2026-12-23〜26に、この手順の1〜4・6・7を済ませた（6のマージが先になり、2は12-26。5は行っていない）。やり直すときや、別の環境に置くときも同じ順に行う。**4を済ませる前にアプリのPRをマージしない**（新しいアプリは古いWorkerでは翻訳できない）。

1. D1のデータベースを作り（例 `coaching-l-translation-ledger`。場所は自動のまま、表は作らない）、Workerの Settings → Bindings（Production）で、バインディング `LEDGER` としてつなぐ。
2. Workerの Settings → Trigger events → Cron triggers で、定期実行を毎日1回にする（「Cron expression」に `10 18 * * *`＝日本時間3時10分。時刻はUTCで指定）。動いたことは、翌日以降にD1のデータベースの Metrics で確かめる：3時10分ごろに処理があり、下の一覧に `DELETE FROM requests …` がある（この文を使うのは定期実行だけ。「Next」は次の予定で、動いた証拠にはならない）。
3. 変数 `TRANSLATION_ENGINE=deepl`、`DAILY_LIMIT_PER_USER=50`、`MONTHLY_BUDGET_MICRO_USD=1500000` を、種類「Text」で Production に設定する（空白・引用符・カンマを入れない）。
4. PRの最終版の `worker.js` を、Edit code で**全部入れ替えて** Deploy する。この時点で古いアプリ（`/translate`）からの翻訳は止まる。
   - 新しいコードかどうかは、編集画面で `LEDGER` を検索して確かめる（古いコードには1つもない）。`/v2/translate` では見分けられない（古いコードにも、DeepLのアドレス `api-free.deepl.com/v2/translate` として入っている）。
   - 編集画面のコードが新しくても、Deploy するまで本番では動かない。
5. 許可されたOrigin（`Origin: https://tools.coaching-l.net`）を付けたPOSTで、認証なしの `/v2/translate` が401、`/translate` が404になることを確かめる（翻訳文は送らない。Originがないと、どちらも403になり確かめられない）。
6. すぐに管理者がGitHubでアプリのPRを手動マージする（AIはマージしない）。
7. アプリが新しい版になった後、ログイン→送信先の確認→翻訳ができること、台帳の `requests` に1行増えることを確かめる。D1の Console で次を翻訳の前と後に実行し（読むだけ）、いちばん上の時刻が今の翻訳の時刻に変わり、`settled`・`ok` なら正常（時刻を見ないと、前の翻訳の記録と区別できない）。新しく作ったデータベースでは、最初の翻訳の前は `no such table: requests` と出る（表は、最初の翻訳か定期実行のときにWorkerが作る）。そのまま翻訳を試し、その後に確かめる。
   ```sql
   SELECT datetime(created_at / 1000, 'unixepoch', '+9 hours') AS time_jst, engine, state, result FROM requests ORDER BY created_at DESC LIMIT 5;
   ```
   - 必ず新しい版のアプリで確かめる。翻訳の画面の下に「運営者が選んだサービス。1人1日の回数と…」と出るのが新しい版。古い版は、ページ下の「ご利用にあたって」→「新しいバージョンに更新する」で更新する。
   - まだ訳したことのない文で確かめる（保存済みの訳は、Workerを通らずに表示される）。

**翻訳できないときの見方**

アプリの案内の最後に出る「エラーコード」で、原因を絞る。違う原因でも同じ文になる案内にだけ付く（上限・一時停止など、文だけで原因が分かるものには付かない）。

| エラーコード | 考えられる原因 |
|---|---|
| `404` | 本番のWorkerが古い（4をやり直す） |
| `503 unavailable` | 設定の不足、ログインの公開鍵の取得の失敗、短時間の回数制限の仕組みの障害、台帳の障害 |
| `502 upstream_rejected 403` など | 提供会社（DeepLなど）が成功以外を返した。最後の数字は提供会社の番号：`403` はキー・契約、`5` で始まる番号は提供会社の側の一時的な障害の見込み |
| `429` | 短い時間に続けて使いすぎた（1分に10回まで）か、提供会社の側の利用制限 |
| `456` | DeepLのクレジットの使い切り |
| `502 result_unknown` | 提供会社へ送ろうとしたが、要求が届いたか、処理されたか、結果を確かめられなかった（つながらない、12秒以内に応答がない、途中で通信が切れた、応答を読めない）。有料のAIでは、断られて費用が分からないときも（かかった可能性があるため） |
| `timeout` | 15秒待っても、Workerから応答がなかった |
| `network` | 通信が途切れた（応答の途中で切れたときも）か、ブラウザが応答を読めなかった（許可していないアドレスからの利用、古いWorkerで事前確認が断られたときなど） |
| `401` | ログインの期限切れ。ログインし直しても続くなら、`TEAM_DOMAIN`・`ACCESS_AUD` の設定 |
| `200` | 応答の形が正しくない、訳が空か長すぎる、応答にあるサービスの名前が承認した送信先と違うなど |
| そのほか（`400`・`403`・`504` など） | アプリとWorkerの版の違い、途中の中継サーバーの障害など |

送信先の設定（アプリの `translation-config.js` とWorkerの `TRANSLATION_ENGINE`）が違うときは、コードではなく「翻訳サービスが変更されました」と出る。

Cloudflareの画面で分かること：

| 見えるもの | 考えられる原因 |
|---|---|
| 上のSQLが、翻訳を試した後も `no such table: requests` | Workerが台帳まで進めていない。古いコードのまま（4）、バインディングや変数の不足（1・3）、表の作成の失敗 |
| 古い版のアプリでだけ翻訳できる | 本番のWorkerが古い（4をやり直す） |
| `requests` の `result` が `upstream_rejected` | 提供会社が断った。画面のコードは、DeepLなら `502 upstream_rejected …`、有料のAIなら `502 result_unknown` |
| 同じく `upstream_limit` | DeepLの利用制限・クレジットの使い切り。画面のコードは `429`・`456` |
| 同じく `timeout`・`connection`・`upstream_unreadable` | 提供会社につながらない（要求が届いたかも分からない）、応答が届かない・読めない。画面のコードは `502 result_unknown` |

人やAIに相談するときは、**画面の案内とエラーコードだけ**を送る。ブラウザの開発ツールの情報（Headers・Payload・Cookie・Response）は送らない。ログイン用の `/auth/handoff` の Response にはログインのトークンが、翻訳できたときの Response には教材の訳が入る。

有料のAI（Claude・OpenAI）は、この後、管理者の承認のうえで、専用のキー・前払い・提供会社の側の上限を用意し、実例で、実際の料金が予約した最大の費用の内側に収まることを確かめてから切り替える（ARCHITECTURE 9章）。

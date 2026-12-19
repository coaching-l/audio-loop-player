// Test page for the sign-in check (verification only, not the app). It sits on the app's
// own site, so the sign-in window and the API call are tried exactly as the app will make
// them: from https://tools.coaching-l.net to the verification Worker, another site.
// The token stays in memory only (client.js); this page stores nothing.
import { createAuthClient } from "../workers/auth-poc/client.js";

// The verification Worker. Its APP_ORIGIN must be https://tools.coaching-l.net.
// (Also in index.html's Content-Security-Policy; a test checks the two match.)
export const API_ORIGIN = "https://coaching-l-auth-poc.hitch1126.workers.dev";

const auth = createAuthClient({ apiOrigin: API_ORIGIN });
const $ = (id) => document.getElementById(id);
const show = (text, kind = "") => {
  $("result").textContent = text;
  $("result").className = kind;
};
// Bumped by each sign-in and sign-out, so a late answer does not overwrite what came after.
let turn = 0;
const refresh = () => {
  $("state").textContent = auth.signedIn() ? "ログイン中" : "ログインしていません";
};

const signInMessages = {
  popup_blocked: "小窓を開けませんでした。ポップアップがブロックされた可能性があります。",
  timeout: "5分以内にログインが完了しませんでした。小窓から、このページに戻れなかった可能性があります。",
  replaced: "前のログインを取り消しました。",
  signed_out: "ログアウトしたため、ログインを取り消しました。",
};

// What the Worker's answer means, judged by status and body together.
function explain(status, body) {
  if (status === 200 && body.ok === true)
    return ["本人確認OK。上流（翻訳APIの代わり）の呼び出しも成功しました。", "ok"];
  if (status === 503 && body.error === "no_upstream")
    return ["本人確認OK。上流（翻訳API）は未設定のため、ここで止まりました。この検証では、これが成功です。", "ok"];
  if (status === 401 && body.error === "unauthenticated")
    return ["本人確認NG：ログインしていないか、ログインの期限が切れています。もう一度ログインしてください。", "ng"];
  if (status === 403 && body.error === "not_allowed")
    return ["本人確認NG：許可されたメールアドレスではありません。", "ng"];
  if (status === 503 && body.error === "unavailable")
    return ["Workerが公開鍵を取得できませんでした。1分ほど待って、もう一度試してください。", "ng"];
  return [`想定外の応答です（${status} ${typeof body.error === "string" ? body.error : ""}）。`, "ng"];
}

$("in").onclick = () => {
  turn++;
  // Opened right here in the tap, with nothing awaited first, so it is not blocked.
  const signingIn = auth.signIn();
  show("ログイン中…（小窓でログインしてください）");
  signingIn.then(
    () => show("ログインしました。小窓から、このページに戻れました。", "ok"),
    (error) => show(signInMessages[error.message] || `ログインできませんでした（${error.message}）。`, "ng"),
  ).finally(refresh);
};

$("call").onclick = async () => {
  if (!auth.signedIn()) {
    refresh();
    return show("先にログインしてください。", "ng");
  }
  show("確認中…");
  const mine = turn;
  try {
    const response = await auth.call("/api/check", { text: "テスト" });
    const body = await response.json().catch(() => ({}));
    if (mine !== turn) return;
    const [text, kind] = explain(response.status, body && typeof body === "object" ? body : {});
    show(text, kind);
  } catch {
    if (mine !== turn) return;
    show("Workerと通信できませんでした。Workerの設定（APP_ORIGIN）が https://tools.coaching-l.net でない可能性があります。", "ng");
  }
  refresh();
};

$("out").onclick = () => {
  turn++;
  auth.signOut();
  show("ログアウトしました（このページが覚えていたログインを消しました）。");
  refresh();
};

refresh();

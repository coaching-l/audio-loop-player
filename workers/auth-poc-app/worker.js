// Test page for the sign-in check (verification only, not the app).
// A separate site from the API Worker (coaching-l-auth-poc), as the real app will be, so
// the sign-in window and its hand-off can be tried on a phone. It stores nothing.
//
// Setting (Worker variable): API_ORIGIN, the API Worker's address, for example
// https://coaching-l-auth-poc.<account>.workers.dev (no trailing slash). The API Worker's
// APP_ORIGIN must then be this page's address.

const ORIGIN = /^(https:\/\/[a-z0-9.-]+(:\d+)?|http:\/\/(127\.0\.0\.1|localhost)(:\d+)?)$/;

// ---- Copied from ../auth-poc/client.js ("export" removed). A test checks they match. ----
const randomState = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

function createAuthClient({ apiOrigin, timeout = 5 * 60 * 1000 }) {
  let session = null; // { token, exp }
  let waiting = null; // the sign-in being waited for: { cancel }
  const signedIn = () => !!session && session.exp * 1000 > Date.now() + 30000;

  // Must run from a tap or click, or the browser blocks the window. A new attempt, or
  // signing out, cancels the one still waiting, so its late answer is ignored.
  function signIn() {
    waiting?.cancel(new Error("replaced"));
    const state = randomState();
    const popup = window.open(
      `${apiOrigin}/auth/handoff?state=${state}`,
      "audio-loop-sign-in",
      "popup,width=480,height=640",
    );
    if (!popup) return Promise.reject(new Error("popup_blocked"));
    return new Promise((resolve, reject) => {
      const attempt = { cancel: (error) => finish(error) };
      waiting = attempt;
      const timer = setTimeout(() => finish(new Error("timeout")), timeout);
      function finish(error) {
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        if (waiting === attempt) waiting = null;
        if (error) reject(error);
        else resolve();
      }
      function onMessage(event) {
        // Only the sign-in window we opened, from the API's exact origin, for this attempt.
        if (waiting !== attempt) return;
        if (event.origin !== apiOrigin || event.source !== popup) return;
        const data = event.data;
        if (data?.type !== "audio-loop-auth" || data.state !== state) return;
        if (typeof data.token !== "string" || typeof data.exp !== "number") return;
        session = { token: data.token, exp: data.exp };
        finish();
      }
      window.addEventListener("message", onMessage);
    });
  }

  function signOut() {
    waiting?.cancel(new Error("signed_out"));
    session = null;
  }

  async function call(path, body) {
    if (!signedIn()) throw new Error("sign_in_required");
    const response = await fetch(`${apiOrigin}${path}`, {
      method: "POST",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      headers: { "Authorization": `Bearer ${session.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.status === 401) session = null;
    return response;
  }

  return { signIn, signOut, call, signedIn };
}

// ---- End of the copy. ----

// Runs in the browser: the buttons and the messages, in Japanese.
function startPage(apiOrigin) {
  const auth = createAuthClient({ apiOrigin });
  const $ = (id) => document.getElementById(id);
  const show = (text, kind = "") => {
    $("result").textContent = text;
    $("result").className = kind;
  };
  const refresh = () => {
    $("state").textContent = auth.signedIn() ? "ログイン中" : "ログインしていません";
  };
  const signInMessages = {
    popup_blocked: "小窓を開けませんでした。ポップアップがブロックされた可能性があります。",
    timeout: "5分以内にログインが完了しませんでした。小窓から、このページに戻れなかった可能性があります。",
    replaced: "前のログインを取り消しました。",
    signed_out: "ログアウトしたため、ログインを取り消しました。",
  };
  const apiMessages = {
    200: ["本人確認OK。上流（翻訳APIの代わり）の呼び出しも成功しました。", "ok"],
    no_upstream: ["本人確認OK。上流（翻訳API）は未設定のため、ここで止まりました。この検証では、これが成功です。", "ok"],
    unauthenticated: ["本人確認NG：ログインしていないか、ログインの期限が切れています。もう一度ログインしてください。", "ng"],
    not_allowed: ["本人確認NG：許可されたメールアドレスではありません。", "ng"],
    origin: ["拒否：このページのアドレスが、WorkerのAPP_ORIGINと一致していません。", "ng"],
    unavailable: ["Workerが公開鍵を取得できませんでした。1分ほど待って、もう一度試してください。", "ng"],
  };
  $("in").onclick = () => {
    show("ログイン中…（小窓でログインしてください）");
    auth.signIn().then(
      () => show("ログインしました。小窓から、このページに戻れました。", "ok"),
      (error) => show(signInMessages[error.message] || `ログインできませんでした（${error.message}）。`, "ng"),
    ).finally(refresh);
  };
  $("call").onclick = async () => {
    if (!auth.signedIn()) return show("先にログインしてください。", "ng");
    show("確認中…");
    try {
      const response = await auth.call("/api/check", { text: "テスト" });
      const body = await response.json().catch(() => ({}));
      const [text, kind] = apiMessages[response.status === 200 ? 200 : body.error]
        || [`想定外の応答です（${response.status} ${body.error || ""}）。`, "ng"];
      show(text, kind);
    } catch {
      show("Workerと通信できませんでした。Workerの設定（APP_ORIGIN）が、このページのアドレスと違う可能性があります。", "ng");
    }
    refresh();
  };
  $("out").onclick = () => {
    auth.signOut();
    show("ログアウトしました（このページが覚えていたログインを消しました）。");
    refresh();
  };
  refresh();
}

const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

function page(apiOrigin, nonce) {
  return `<!doctype html><html lang="ja"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>ログインの検証（テスト用）</title>
<style nonce="${nonce}">
body { font-family: system-ui, sans-serif; margin: 0 auto; max-width: 40rem; padding: 1rem; line-height: 1.6; }
button { display: block; width: 100%; font-size: 1.1rem; padding: 0.8rem; margin: 0.6rem 0; }
#result { padding: 0.8rem; border-radius: 0.4rem; background: #f0f0f0; min-height: 1.6em; }
#result.ok { background: #e3f6e3; } #result.ng { background: #fde8e8; }
small { color: #555; overflow-wrap: anywhere; }
</style>
<h1>ログインの検証（テスト用）</h1>
<p>アプリ本体ではありません。教材や設定は扱いません。</p>
<p>状態：<strong id="state">ログインしていません</strong></p>
<button id="in" type="button">ログイン</button>
<button id="call" type="button">APIを呼ぶ（本人確認）</button>
<button id="out" type="button">ログアウト</button>
<p id="result" role="status" aria-live="polite"></p>
<p><small>APIのアドレス：${apiOrigin}</small></p>
<script nonce="${nonce}">
const randomState = ${randomState};
${createAuthClient}
(${startPage})(${JSON.stringify(apiOrigin)});
</script>`;
}

export default {
  async fetch(request, env) {
    const apiOrigin = String(env.API_ORIGIN || "");
    const path = new URL(request.url).pathname;
    if (request.method !== "GET" || path !== "/")
      return new Response("見つかりません。", { status: 404, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
    if (!ORIGIN.test(apiOrigin))
      return new Response("設定が未完了です（API_ORIGIN）。", { status: 503, headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" } });
    const nonce = crypto.randomUUID().replace(/-/g, "");
    return new Response(page(apiOrigin, nonce), {
      headers: {
        ...headers,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src ${apiOrigin}; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        "X-Frame-Options": "DENY",
      },
    });
  },
};

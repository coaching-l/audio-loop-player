// Sign-in for the translation API (Cloudflare Access), used by the app and the test page.
// The Access token lives only in this module's memory: not in localStorage, cookies, the
// URL or the Service Worker cache. Reloading the page forgets it; signing in again is
// quick while the Access session lasts (no new PIN).

const randomState = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

export function createAuthClient({ apiOrigin, timeout = 5 * 60 * 1000 }) {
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
        // Signed in, but this user may not use the API: no token comes, only the refusal.
        if (data.error === "not_allowed") return finish(new Error("not_allowed"));
        if (typeof data.token !== "string" || typeof data.exp !== "number") return;
        session = { token: data.token, exp: data.exp };
        finish();
      }
      window.addEventListener("message", onMessage);
    });
  }

  // Stops waiting for a sign-in (its late answer is then ignored) but keeps a session.
  function cancelSignIn(reason = "cancelled") {
    waiting?.cancel(new Error(reason));
  }

  function signOut() {
    cancelSignIn("signed_out");
    session = null;
  }

  async function call(path, body, { signal } = {}) {
    if (!signedIn()) throw new Error("sign_in_required");
    const used = session;
    const response = await fetch(`${apiOrigin}${path}`, {
      method: "POST",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      headers: { "Authorization": `Bearer ${used.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    });
    // Only the session this call used: a late 401 must not end a newer sign-in.
    if (response.status === 401 && session === used) session = null;
    return response;
  }

  // Who is signed in, read from the token (issuer and user number, no email), only to keep
  // per-user settings on this device apart. The Worker verifies the token; this does not.
  function identity() {
    if (!signedIn()) return null;
    try {
      const claims = JSON.parse(atob(session.token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
      return typeof claims.iss === "string" && typeof claims.sub === "string" && claims.sub ? `${claims.iss}|${claims.sub}` : null;
    } catch {
      return null;
    }
  }

  return { signIn, cancelSignIn, signOut, call, signedIn, identity };
}

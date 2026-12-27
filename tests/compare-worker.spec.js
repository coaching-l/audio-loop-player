import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { test, expect } from "@playwright/test";
import worker, { CASES, SERVICES, highestCost, realCost } from "../workers/compare/worker.js";
import { ENGINES, actualCost, aiRequest, deeplRequest, maxCost } from "../workers/translation/worker.js";
import { createLedger } from "./d1-fake.mjs";

// The admin's comparison page and its Worker, run in Node with stand-ins for DeepL and
// Anthropic, and SQLite in memory for its D1 database: no real service is called.
const PASSPHRASE = "correct horse battery staple";
const KEYS = { COMPARE_PASSPHRASE: PASSPHRASE, DEEPL_API_KEY: "deepl-secret", ANTHROPIC_API_KEY: "anthropic-secret" };
const USAGE = { input_tokens: 300, output_tokens: 100 };
const claudeAnswer = (text, usage = USAGE) => Response.json({ stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text }], usage });

const realFetch = globalThis.fetch;
let calls, answer, ENV;
test.beforeEach(() => {
  ENV = { ...KEYS, COMPARE_DB: createLedger({ empty: true }) };
  calls = [];
  answer = () => null;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body), name = body.text ? "deepl" : body.model.includes("sonnet") ? "sonnet" : "haiku";
    calls.push({ url, name, body, headers: init.headers, redirect: init.redirect });
    return (await answer(name, body)) ?? (body.text ? Response.json({ translations: [{ text: "ディープエルの訳" }] }) : claudeAnswer(`${name}の訳`));
  };
});
test.afterEach(() => { globalThis.fetch = realFetch; });
const count = () => calls.reduce((all, { name }) => ({ ...all, [name]: (all[name] || 0) + 1 }), {});

test.describe("the Worker", () => {
  test.beforeEach(({}, testInfo) => test.skip(testInfo.project.name !== "chromium", "Runs in Node; once is enough."));
  const post = async (path, body, env = ENV, ctx = undefined) => {
    const response = await worker.fetch(new Request(`https://compare.example${path}`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }), env, ctx);
    return { status: response.status, body: await response.json() };
  };
  const open = (env = ENV) => post("/start", { passphrase: PASSPHRASE }, env);
  const ask = (service, index) => post("/ask", { passphrase: PASSPHRASE, service, index });
  // As the page does: for the row that stops the service, as it is now or was seen before.
  const halt = (service) => ENV.COMPARE_DB.rows("SELECT item AS 'index', sent_at AS sentAt, state FROM compare_answers WHERE service = ? AND state NOT IN ('done', 'checked')", service)[0];
  const resume = (service, seen = halt(service)) => post("/resume", { passphrase: PASSPHRASE, service, ...seen });
  const states = () => ENV.COMPARE_DB.rows("SELECT service || '/' || item || ' ' || state AS s FROM compare_answers ORDER BY service, item").map((row) => row.s);

  test("sends, reads and counts exactly as the production Worker does", async () => {
    const { deepl, haiku, sonnet } = SERVICES, plain = (call) => ({ url: call.url, headers: call.headers, body: call.body });
    const dearer = { ...ENGINES.anthropic, model: "claude-sonnet-5-6", input: 2000000, output: 10000000 };
    for (const item of CASES) {
      expect(plain(deepl.request(item, "k"))).toEqual(plain(deeplRequest(item, "k")));
      const production = plain(aiRequest("anthropic", ENGINES.anthropic, item, "k"));
      expect(plain(haiku.request(item, "k"))).toEqual(production);
      expect(highestCost(haiku, production.body)).toBe(maxCost(ENGINES.anthropic, production.body));
      // The other model: the same request, but it cannot turn its thinking off.
      const other = plain(sonnet.request(item, "k"));
      expect(JSON.parse(other.body)).toEqual({ ...JSON.parse(production.body), model: "claude-sonnet-5-6", thinking: { type: "adaptive" } });
      expect(highestCost(sonnet, other.body)).toBe(maxCost(dearer, other.body));
    }
    const cached = { ...USAGE, cache_creation_input_tokens: 7, cache_read_input_tokens: 5 };
    expect(realCost(haiku, { input: 12345, output: 678 })).toBe(actualCost(ENGINES.anthropic, { input: 12345, output: 678 }));
    for (const make of [
      () => claudeAnswer(" 訳 "), () => claudeAnswer(""), () => claudeAnswer("訳", cached), () => claudeAnswer("訳", { input_tokens: -1, output_tokens: 1 }), () => claudeAnswer("訳", null),
      () => claudeAnswer("あ".repeat(10001)), () => Response.json({ stop_reason: "max_tokens", content: [{ type: "text", text: "途中" }], usage: USAGE }),
      () => Response.json({ stop_reason: "refusal", content: [], usage: USAGE }), () => Response.json(null),
    ]) {
      const expected = await aiRequest("anthropic", ENGINES.anthropic, CASES[0], "k").read(make());
      expect(await haiku.read(make())).toEqual({ translation: expected.translation ?? null, usage: expected.usage });
    }
    for (const make of [() => Response.json({ translations: [{ text: "訳" }] }), () => Response.json({ translations: [] }), () => Response.json({})])
      expect((await deepl.read(make())).translation).toBe((await deeplRequest(CASES[0], "k").read(make())).translation ?? null);
  });

  test("has the sentences of the research files, in one file that can be pasted", async () => {
    const read = async (name) => JSON.parse(await readFile(new URL(`../research/coaching-translation/${name}`, import.meta.url), "utf8"));
    const pick = (domain) => ({ language, target, before, after, reference }) => ({ language, source: target, before, after, domain, reference });
    expect(CASES).toEqual([
      ...(await read("cases.json")).flatMap((item) => [pick("coaching")(item), pick("general")(item)]),
      ...(await read("general-cases.json")).map(pick("general")),
    ]);
    const source = await readFile(new URL("../workers/compare/worker.js", import.meta.url), "utf8");
    expect(source).not.toMatch(/^\s*import\s/m);
  });

  test("nothing is sent without the passphrase, a known service and sentence, and a key", async () => {
    const good = { passphrase: PASSPHRASE, service: "haiku", index: 0 };
    // Before the page was ever opened there is no table: it cannot be written down.
    expect(await post("/ask", good)).toEqual({ status: 503, body: { error: "database" } });
    await open();
    for (const [env, body, status, error] of [
      [{ ...ENV, COMPARE_DB: undefined }, good, 503, "database_not_set"],
      [{ ...ENV, COMPARE_PASSPHRASE: undefined }, { ...good, passphrase: undefined }, 503, "passphrase_not_set"],
      [{ ...ENV, COMPARE_PASSPHRASE: "short" }, { ...good, passphrase: "short" }, 503, "passphrase_not_set"],
      [ENV, { ...good, passphrase: `${PASSPHRASE}x` }, 403, "passphrase"], [ENV, { ...good, passphrase: undefined }, 403, "passphrase"],
      [ENV, "null", 403, "passphrase"], [ENV, "not json", 400, "request"],
      [ENV, { ...good, service: "openai" }, 400, "request"], [ENV, { ...good, service: "constructor" }, 400, "request"], [ENV, { ...good, service: ["haiku"] }, 400, "request"],
      [ENV, { ...good, index: CASES.length }, 400, "request"], [ENV, { ...good, index: -1 }, 400, "request"], [ENV, { ...good, index: "0" }, 400, "request"],
      [{ ...ENV, ANTHROPIC_API_KEY: "" }, good, 503, "key_not_set"], [{ ...ENV, ANTHROPIC_API_KEY: "a b" }, good, 503, "key_not_set"],
    ]) expect(await post("/ask", body, env), JSON.stringify(body)).toEqual({ status, body: { error } });
    for (const path of ["/start", "/resume"]) expect((await post(path, { passphrase: "wrong", service: "haiku" })).status).toBe(403);
    expect((await post("/resume", { passphrase: PASSPHRASE, service: "openai" })).status).toBe(400);
    ENV.COMPARE_DB.broken = true;
    for (const path of ["/start", "/ask", "/resume"]) expect(await post(path, { ...good, sentAt: 1, state: "problem" })).toEqual({ status: 503, body: { error: "database" } });
    ENV.COMPARE_DB.broken = false;
    expect(states()).toEqual([]);
    expect((await worker.fetch(new Request("https://compare.example/ask"), ENV)).status).toBe(405);
    expect((await worker.fetch(new Request("https://compare.example/other"), ENV)).status).toBe(404);
    expect(calls).toHaveLength(0);
    // The page itself needs no passphrase, and holds neither sentences nor secrets.
    const page = await worker.fetch(new Request("https://compare.example/"), ENV), html = await page.text();
    expect(html).not.toMatch(/secret|correct horse|How does that sit/);
    expect(page.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    // The passphrase typed on a phone: spaces at the ends and full-width letters do not matter.
    expect((await post("/ask", { ...good, passphrase: ` ${PASSPHRASE.replace("c", "ｃ")} ` })).status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "https://api.anthropic.com/v1/messages", redirect: "manual" });
  });

  test("answers with the seconds and the costs, and never the service's own error text", async () => {
    const one = async (service) => {
      ENV.COMPARE_DB = createLedger({ empty: true });
      await open();
      const { answer: row } = (await ask(service, 0)).body;
      // What is kept is what was answered.
      expect((await open()).body.answers).toEqual([row]);
      return row;
    };
    expect(await one("deepl")).toEqual({ service: "deepl", index: 0, sentAt: expect.any(Number), state: "done", translation: "ディープエルの訳", seconds: expect.any(Number) });
    const sonnet = await one("sonnet");
    expect(sonnet).toMatchObject({ state: "done", translation: "sonnetの訳", cost: 1600, input: 300, output: 100, outputLimit: 2048 });
    expect(sonnet.stop).toBeUndefined();
    expect(sonnet.highest).toBeGreaterThan(20480);
    for (const [make, expected] of [
      [() => Response.json({ error: { message: "anthropic-secret" } }, { status: 401 }), { state: "refused", error: "401", cost: null }],
      [() => Response.json({ error: { message: "anthropic-secret" } }, { status: 529 }), { state: "problem", error: "529", stop: "費用が不明" }],
      [() => { throw new Error("anthropic-secret"); }, { state: "problem", error: "通信の失敗", stop: "費用が不明" }],
      [() => new Response("anthropic-secret"), { state: "problem", error: "通信の失敗", stop: "費用が不明" }],
      [() => claudeAnswer("", USAGE), { state: "problem", error: "訳なし", cost: 80 }],
      [() => claudeAnswer("訳", null), { state: "problem", translation: "訳", stop: "費用が不明" }],
      [() => claudeAnswer("訳", { input_tokens: 300000, output_tokens: 2048 }), { state: "problem", translation: "訳", stop: "費用が見積もりを超過" }],
    ]) {
      answer = make;
      const result = await one("haiku");
      expect(result).toMatchObject(expected);
      expect(JSON.stringify(result)).not.toContain("secret");
      expect(JSON.stringify(ENV.COMPARE_DB.rows("SELECT * FROM compare_answers"))).not.toMatch(/secret|correct horse/);
    }
    // Only services with a key are offered.
    const start = (await open({ ...ENV, DEEPL_API_KEY: "" })).body;
    expect(start.services.map((service) => service.id)).toEqual(["haiku", "sonnet"]);
    expect(start.missing).toEqual([{ label: "DeepL", key: "DEEPL_API_KEY" }]);
  });

  test("each sentence goes to each service once, whoever asks and however often", async () => {
    await open();
    expect((await ask("haiku", 0)).status).toBe(200);
    expect(await ask("haiku", 0)).toEqual({ status: 409, body: { error: "already" } });
    // At the same moment: the same sentence, then two for one service (one at a time, so
    // that nothing goes out while a cost is still unknown).
    answer = () => new Promise((resolve) => setTimeout(resolve, 30, null));
    const same = await Promise.all([ask("sonnet", 0), ask("sonnet", 0)]);
    expect(same.map((r) => r.status).sort()).toEqual([200, 409]);
    const two = await Promise.all([ask("sonnet", 1), ask("sonnet", 2)]);
    expect(two.map((r) => r.body.error).filter(Boolean)).toEqual(["stopped"]);
    expect(count()).toEqual({ haiku: 1, sonnet: 2 });
    answer = () => null;
    for (let i = 0; i < CASES.length; i++) for (const id of Object.keys(SERVICES)) { await ask(id, i); await ask(id, i); }
    expect(count()).toEqual({ deepl: 20, haiku: 20, sonnet: 20 });
    for (const id of Object.keys(SERVICES)) expect((await resume(id)).body.error).toBe("changed");
    expect((await ask("sonnet", 5)).body.error).toBe("already");
    expect(calls).toHaveLength(60);
  });

  test("a service with a problem gets nothing more until the admin says so", async () => {
    await open();
    for (const [make, again] of [
      [() => claudeAnswer("訳", null), "already"], [() => claudeAnswer("訳", { input_tokens: 9000, output_tokens: 2048 }), "already"],
      [() => new Response("", { status: 500 }), "already"], [() => { throw new Error("lost"); }, "already"], [() => claudeAnswer("", USAGE), "already"],
      // Refused by the service: not carried out, so it may be sent again after the go-ahead.
      [() => new Response("", { status: 401 }), undefined], [() => new Response("", { status: 429 }), undefined],
    ]) {
      ENV.COMPARE_DB.sqlite.exec("DELETE FROM compare_answers");
      answer = (name) => name === "sonnet" ? make() : null;
      expect((await ask("sonnet", 0)).status).toBe(200);
      answer = () => null;
      const before = calls.length;
      expect(await ask("sonnet", 1)).toEqual({ status: 409, body: { error: "stopped" } });
      await open();
      expect(await ask("sonnet", 1)).toEqual({ status: 409, body: { error: "stopped" } });
      await resume("haiku", halt("sonnet"));
      expect((await ask("sonnet", 1)).status).toBe(409);
      expect(calls).toHaveLength(before);
      expect((await ask("haiku", 1)).status).toBe(200);
      expect((await resume("sonnet")).status).toBe(200);
      expect((await ask("sonnet", 1)).status).toBe(200);
      expect((await ask("sonnet", 0)).body.error).toBe(again);
    }
  });

  test("only the problem the admin has seen can be resumed", async () => {
    await open();
    answer = (name) => name === "sonnet" ? claudeAnswer("訳", null) : null;
    await ask("sonnet", 0);
    const first = halt("sonnet");
    for (const seen of [{}, { ...first, index: 1 }, { ...first, sentAt: first.sentAt - 1 }, { ...first, state: "refused" }, { ...first, state: "sending" },
      { ...first, state: "done" }, { ...first, index: "0" }, { ...first, sentAt: null }])
      expect(await resume("sonnet", seen), JSON.stringify(seen)).toEqual({ status: 409, body: { error: "changed" } });
    expect(states()).toEqual(["sonnet/0 problem"]);
    expect((await resume("sonnet", first)).status).toBe(200);
    // It went on and met another problem: the go-ahead for the first one is not for this.
    answer = (name) => name === "sonnet" ? claudeAnswer("訳", { input_tokens: 9000, output_tokens: 2048 }) : null;
    await ask("sonnet", 1);
    expect((await resume("sonnet", first)).body.error).toBe("changed");
    expect((await ask("sonnet", 2)).body.error).toBe("stopped");
    expect(states()).toEqual(["sonnet/0 checked", "sonnet/1 problem"]);
    // Seen as "sending", it has become a problem since.
    expect((await resume("sonnet", { ...halt("sonnet"), state: "sending" })).body.error).toBe("changed");
    expect(calls).toHaveLength(2);
  });

  test("a database with other tables is not used, nor changed", async () => {
    for (const db of [createLedger(), createLedger({ empty: true })]) {
      if (!db.rows("SELECT name FROM sqlite_master").length) db.sqlite.exec("CREATE TABLE notes (text TEXT)");
      const before = db.rows("SELECT name FROM sqlite_master ORDER BY name");
      const env = { ...ENV, COMPARE_DB: db };
      expect(await open(env)).toEqual({ status: 503, body: { error: "database_in_use" } });
      expect((await post("/ask", { passphrase: PASSPHRASE, service: "haiku", index: 0 }, env)).status).toBe(503);
      expect(db.rows("SELECT name FROM sqlite_master ORDER BY name")).toEqual(before);
    }
    // D1's own table is there in every database.
    ENV.COMPARE_DB.sqlite.exec("CREATE TABLE _cf_KV (key TEXT PRIMARY KEY)");
    for (let i = 0; i < 2; i++) expect((await open()).status).toBe(200);
    expect(calls).toHaveLength(0);
  });

  test("what was sent is known before it goes out, and kept when the page or the Worker is gone", async () => {
    await open();
    let during;
    answer = () => { during = states(); return null; };
    const waited = [];
    const response = post("/ask", { passphrase: PASSPHRASE, service: "haiku", index: 3 }, ENV, { waitUntil: (work) => waited.push(work) });
    await response;
    expect(during).toEqual(["haiku/3 sending"]);
    expect(states()).toEqual(["haiku/3 done"]);
    // Cloudflare carries on with this after the page has gone.
    expect(await waited[0]).toMatchObject({ service: "haiku", index: 3, state: "done" });
    // The answer cannot be written down: it is shown, and the service is stopped.
    answer = () => { ENV.COMPARE_DB.broken = true; return null; };
    const lost = await ask("sonnet", 0);
    ENV.COMPARE_DB.broken = false;
    answer = () => null;
    expect(lost.body.answer).toMatchObject({ state: "sending", translation: "sonnetの訳", stop: "結果を記録できませんでした" });
    expect((await ask("sonnet", 1)).body.error).toBe("stopped");
    // It may still be on its way: not yet. After a minute it cannot be.
    expect(await resume("sonnet")).toEqual({ status: 409, body: { error: "sending" } });
    ENV.COMPARE_DB.sqlite.exec("UPDATE compare_answers SET sent_at = sent_at - 61000");
    expect((await resume("sonnet")).body.answers.at(-1)).toEqual({ service: "sonnet", index: 0, sentAt: expect.any(Number), state: "checked", error: "結果を受け取れませんでした", cost: null, stop: "費用が不明" });
    expect((await ask("sonnet", 0)).body.error).toBe("already");
    expect((await ask("sonnet", 1)).status).toBe(200);
    expect(count()).toEqual({ haiku: 1, sonnet: 2 });
  });
});

test.describe("the page", () => {
  let server, address, env;
  test.beforeEach(async () => {
    env = ENV;
    server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const result = await worker.fetch(new Request(`http://127.0.0.1${request.url}`, {
        method: request.method, headers: { "Content-Type": request.headers["content-type"] || "" },
        body: request.method === "POST" ? Buffer.concat(chunks) : undefined,
      }), env, { waitUntil() {} });
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(Buffer.from(await result.arrayBuffer()));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    address = `http://127.0.0.1:${server.address().port}/`;
  });
  test.afterEach(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const open = async (page) => {
    await page.goto(address);
    await page.getByLabel("合言葉").fill(PASSPHRASE);
    await page.getByRole("button", { name: "開く" }).click();
    await expect(page.locator("#plan")).toBeVisible();
  };
  const status = (page) => page.locator("#status");
  const accept = (page) => page.on("dialog", (dialog) => dialog.accept());

  test("compares everything once, keeps the results and copies them", async ({ page }) => {
    const problems = [];
    page.on("console", (message) => message.type() === "error" && problems.push(message.text()));
    page.on("pageerror", (error) => problems.push(error.message));
    accept(page);
    await open(page);
    await expect(page.locator("#plan")).toHaveText("まだ送っていないもの：60回（費用の見積もりは最大 $0.4737）");
    expect(calls).toHaveLength(0);
    await page.getByRole("button", { name: "1文だけ試す" }).click();
    await expect(status(page)).toHaveText("終わりました。");
    expect(count()).toEqual({ deepl: 1, haiku: 1, sonnet: 1 });
    await expect(page.getByRole("button", { name: "1文だけ試す" })).toBeDisabled();
    await page.getByRole("button", { name: "全部比べる" }).click();
    await expect(page.locator("#plan")).toHaveText("すべて送りました。");
    await expect(status(page)).toHaveText("終わりました。");
    expect(count()).toEqual({ deepl: 20, haiku: 20, sonnet: 20 });
    expect(new Set(calls.map((call) => JSON.stringify(call.body))).size).toBe(60);
    // No reference translation went out.
    const sent = JSON.stringify(calls.map((call) => call.body));
    for (const item of CASES) expect(sent).not.toContain(item.reference);
    await expect(page.locator("#summary tr").nth(3)).toContainText("Sonnet20 / 20");
    await expect(page.locator("#summary tr").nth(3)).toContainText("$0.0320");
    await expect(page.locator("article")).toHaveCount(20);
    await expect(page.locator("article").first()).toContainText("haikuの訳");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    // Opened again: the results are there, nothing is sent, and the browser kept nothing.
    expect(await page.evaluate(() => localStorage.length + sessionStorage.length + document.cookie.length)).toBe(0);
    expect(await page.locator("#passphrase").inputValue()).toBe("");
    await page.reload();
    await open(page);
    await expect(page.locator("article")).toHaveCount(20);
    await expect(page.locator("#plan")).toHaveText("すべて送りました。");
    await expect(page.getByRole("button", { name: "全部比べる" })).toBeDisabled();
    // The copy, by the way that works in every browser.
    await page.evaluate(() => { Object.defineProperty(navigator, "clipboard", { value: { writeText: () => Promise.reject(new Error("refused")) } }); });
    await page.getByRole("button", { name: "結果をコピー" }).click();
    const text = await page.locator("#text").inputValue();
    expect(text).toContain("| Haiku | 20 / 20 |");
    expect(text).toMatch(/\| How does that sit with you right now\? \| コーチング \| ディープエルの訳 \| haikuの訳 \| sonnetの訳 \| 今、/);
    expect(text).not.toMatch(/secret|correct horse/);
    expect(calls).toHaveLength(60);
    expect(problems).toEqual([]);
  });

  test("a stopped service stays stopped, also opened again, until the admin resumes it", async ({ page }) => {
    const asked = [];
    page.on("dialog", (dialog) => { asked.push(dialog.message()); return dialog.accept(); });
    answer = (name) => name === "sonnet" ? claudeAnswer("訳", { input_tokens: 9000, output_tokens: 2048 }) : name === "deepl" ? new Response("", { status: 456 }) : null;
    await open(page);
    const all = page.getByRole("button", { name: "全部比べる" });
    await all.click();
    await expect(status(page)).toHaveText("終わりました。");
    await expect(page.locator("#stopped")).toContainText("DeepLは止まっています");
    await expect(page.locator("#stopped")).toContainText("Sonnetは止まっています");
    await expect(page.locator("article").first()).toContainText("失敗：456");
    await expect(page.locator("article").first()).toContainText("費用が見積もりを超過");
    await expect(page.locator("#plan")).toHaveText("止まっているサービスのほかは、すべて送りました。");
    expect(count()).toEqual({ deepl: 1, haiku: 20, sonnet: 1 });
    await page.reload();
    await open(page);
    await expect(all).toBeDisabled();
    await expect(page.getByRole("button", { name: "1文だけ試す" })).toBeDisabled();
    expect(count()).toEqual({ deepl: 1, haiku: 20, sonnet: 1 });

    answer = () => null;
    await page.getByRole("button", { name: "Sonnetを再開する" }).click();
    await expect(status(page)).toHaveText("Sonnetを再開しました。");
    expect(asked.at(-1)).toContain("Sonnetの1文目（費用が見積もりを超過）");
    expect(asked.at(-1)).toContain("残高");
    await expect(page.locator("#stopped")).not.toContainText("Sonnet");
    await expect(page.locator("#plan")).toContainText("19回");
    await page.getByRole("button", { name: "DeepLを再開する" }).click();
    // DeepL refused its sentence: it goes again. Sonnet's may have cost: it does not.
    await expect(page.locator("#plan")).toContainText("39回");
    await all.click();
    await expect(page.locator("#plan")).toHaveText("すべて送りました。");
    await expect(status(page)).toHaveText("終わりました。");
    expect(count()).toEqual({ deepl: 21, haiku: 20, sonnet: 20 });
  });

  test("two pages open at once send nothing twice and lose no result", async ({ page, context }) => {
    const other = await context.newPage();
    accept(page);
    accept(other);
    await open(page);
    await open(other);
    await page.getByRole("button", { name: "全部比べる" }).click();
    await expect(page.locator("#plan")).toHaveText("すべて送りました。");
    expect(calls).toHaveLength(60);
    // The other page still shows nothing as sent. It asks before it sends.
    await expect(other.locator("#plan")).toContainText("60回");
    await other.getByRole("button", { name: "1文だけ試す" }).click();
    await expect(status(other)).toHaveText("新しく送るものはありませんでした。\n終わりました。");
    await expect(other.locator("article")).toHaveCount(20);
    expect(calls).toHaveLength(60);
    await page.reload();
    await open(page);
    await expect(page.locator("article")).toHaveCount(20);
    await expect(page.locator("#summary tr").nth(3)).toContainText("Sonnet20 / 20");
  });

  test("what is sent is what the admin agreed to, also when another page has changed it", async ({ page, context }) => {
    const other = await context.newPage(), asked = [];
    accept(page);
    let agree = false, during = null;
    other.on("dialog", async (dialog) => { asked.push(dialog.message()); await during?.(); await (agree ? dialog.accept() : dialog.dismiss()); });
    answer = (name) => name === "sonnet" ? claudeAnswer("訳", null) : null;
    await open(page);
    await page.getByRole("button", { name: "1文だけ試す" }).click();
    await expect(page.locator("#stopped")).toContainText("Sonnetは止まっています");
    answer = () => null;
    await open(other);
    await expect(other.locator("#plan")).toContainText("38回");
    // Resumed on the first page: the second one says so before it sends.
    await page.getByRole("button", { name: "Sonnetを再開する" }).click();
    await expect(status(page)).toHaveText("Sonnetを再開しました。");
    const all = other.getByRole("button", { name: "全部比べる" });
    await all.click();
    await expect(status(other)).toHaveText("送りませんでした。\n終わりました。");
    expect(asked.at(-1)).toMatch(/^57回送ります。.*\$0\.4[0-9]{3} /);
    expect(calls).toHaveLength(3);
    // Resumed while the question is open: what was not in it is not sent.
    answer = (name) => name === "sonnet" ? new Response("", { status: 500 }) : null;
    await page.getByRole("button", { name: "全部比べる" }).click();
    await expect(status(page)).toHaveText("終わりました。");
    expect(count()).toEqual({ deepl: 20, haiku: 20, sonnet: 2 });
    ENV.COMPARE_DB.sqlite.exec("DELETE FROM compare_answers WHERE service <> 'sonnet' AND item > 17");
    answer = () => null;
    agree = true;
    during = () => ENV.COMPARE_DB.sqlite.exec("UPDATE compare_answers SET state = 'checked' WHERE state = 'problem'");
    await all.click();
    await expect(status(other)).toHaveText("終わりました。");
    expect(asked.at(-1)).toMatch(/^4回送ります。/);
    expect(count()).toEqual({ deepl: 22, haiku: 22, sonnet: 2 });
  });

  test("an old page cannot resume a problem it has not shown", async ({ page, context }) => {
    const other = await context.newPage();
    for (const each of [page, other]) accept(each);
    answer = (name) => name === "sonnet" ? claudeAnswer("訳", null) : null;
    await open(page);
    await page.getByRole("button", { name: "1文だけ試す" }).click();
    await expect(page.locator("#stopped")).toContainText("Sonnet");
    await open(other);
    await page.getByRole("button", { name: "Sonnetを再開する" }).click();
    await expect(status(page)).toHaveText("Sonnetを再開しました。");
    answer = (name) => name === "sonnet" ? claudeAnswer("訳", { input_tokens: 9000, output_tokens: 2048 }) : null;
    await page.getByRole("button", { name: "全部比べる" }).click();
    await expect(status(page)).toHaveText("終わりました。");
    const before = calls.length;
    await other.getByRole("button", { name: "Sonnetを再開する" }).click();
    await expect(status(other)).toHaveText("停止の状態が変わっていたため、再開しませんでした。下の最新の結果を確かめてください。");
    await expect(other.locator("article").nth(1)).toContainText("費用が見積もりを超過");
    await expect(other.getByRole("button", { name: "全部比べる" })).toBeDisabled();
    expect(calls).toHaveLength(before);
    // Now it has been shown.
    await other.getByRole("button", { name: "Sonnetを再開する" }).click();
    await expect(status(other)).toHaveText("Sonnetを再開しました。");
  });

  test("a result that could not be written down stays on the page, to be copied", async ({ page }) => {
    accept(page);
    await open(page);
    answer = (name) => { if (name === "sonnet") ENV.COMPARE_DB.broken = true; return null; };
    await page.getByRole("button", { name: "1文だけ試す" }).click();
    await expect(page.locator("#stopped")).toContainText("ページを開き直す前に「結果をコピー」を押してください。");
    ENV.COMPARE_DB.broken = false;
    answer = () => null;
    const first = page.locator("article").first(), sonnet = page.locator("#summary tr").nth(3);
    const shown = async () => {
      await expect(first).toContainText("sonnetの訳");
      await expect(first).toContainText("結果を記録できませんでした");
      await expect(sonnet).toContainText("1 / 20");
      await expect(sonnet).toContainText("$0.0016");
    };
    await shown();
    await page.getByRole("button", { name: "Sonnetを再開する" }).click();
    await expect(status(page)).toContainText("まだ送信中かもしれません。");
    await shown();
    ENV.COMPARE_DB.sqlite.exec("UPDATE compare_answers SET sent_at = sent_at - 61000 WHERE state = 'sending'");
    // (Its time is changed by hand here, so the page has to see it again.)
    await page.route("**/start", async (route) => {
      const response = await route.fetch(), data = await response.json();
      for (const a of data.answers) if (a.state !== "done") a.sentAt += 61000;
      await route.fulfill({ response, json: data });
    });
    await page.route("**/resume", async (route) => {
      const response = await route.fetch({ postData: { ...route.request().postDataJSON(), sentAt: route.request().postDataJSON().sentAt - 61000 } });
      const data = await response.json();
      for (const a of data.answers || []) if (a.state === "checked") a.sentAt += 61000;
      await route.fulfill({ response, json: data });
    });
    await page.getByRole("button", { name: "Sonnetを再開する" }).click();
    await expect(status(page)).toHaveText("Sonnetを再開しました。");
    await shown();
    await page.getByRole("button", { name: "全部比べる" }).click();
    await expect(status(page)).toHaveText("終わりました。");
    await expect(first).toContainText("sonnetの訳");
    await expect(sonnet).toContainText("20 / 20");
    expect(count()).toEqual({ deepl: 20, haiku: 20, sonnet: 20 });
  });

  test("both pages started together: each sentence still goes out once", async ({ page, context }) => {
    const other = await context.newPage();
    for (const each of [page, other]) { accept(each); await open(each); }
    answer = () => new Promise((resolve) => setTimeout(resolve, 20, null));
    await Promise.all([page, other].map((each) => each.getByRole("button", { name: "全部比べる" }).click()));
    for (const each of [page, other]) await expect(status(each)).toContainText("終わりました。");
    // One of them was told that the other is sending, and stopped. It can go on.
    for (const each of [page, other]) {
      const all = each.getByRole("button", { name: "全部比べる" });
      if (await all.isEnabled()) await all.click();
      await expect(status(each)).toContainText("終わりました。");
    }
    expect(count()).toEqual({ deepl: 20, haiku: 20, sonnet: 20 });
    expect(new Set(calls.map((call) => JSON.stringify(call.body))).size).toBe(60);
  });

  test("an answer that is not this Worker's: the run ends, nothing is sent again, its text is not shown", async ({ page }) => {
    accept(page);
    await open(page);
    const all = page.getByRole("button", { name: "全部比べる" });
    let replace;
    // Sonnet's sentence really goes out; only what comes back to the page is changed.
    await page.route("**/ask", async (route) => {
      const response = await route.fetch();
      return route.request().postDataJSON().service === "sonnet" && replace ? route.fulfill(replace(await response.json())) : route.fulfill({ response });
    });
    let sent = 0;
    for (const make of [
      () => ({ status: 502, json: { error: "gateway-text" } }), () => ({ status: 503, json: { error: "passphrase" } }), () => ({ status: 409, body: "<p>gateway-text</p>" }),
      () => ({ json: { error: "gateway-text" } }), () => ({ json: null }),
      // A translation without its cost, with one above the estimate, or for another sentence.
      ({ answer: { cost, ...rest } }) => ({ json: { answer: rest } }),
      ({ answer: row }) => ({ json: { answer: { ...row, cost: 1000000 } } }),
      ({ answer: row }) => ({ json: { answer: { ...row, index: row.index + 1 } } }),
      // Words that are not the Worker's own.
      ...["problem", "refused", "sending", "checked"].flatMap((state) => [
        ({ answer: { translation, ...row } }) => ({ json: { answer: { ...row, state, error: "gateway-text" } } }),
        ({ answer: row }) => ({ json: { answer: { ...row, state, stop: "gateway-text" } } }),
      ]),
      ({ answer: row }) => ({ json: { answer: { ...row, state: "gateway-text" } } }),
    ]) {
      replace = make;
      await all.click();
      await expect(status(page)).toContainText("正しい応答がありませんでした");
      await expect(status(page)).toContainText("終わりました。");
      expect(calls).toHaveLength(sent += 3);
      await expect(page.locator("body")).not.toContainText("gateway-text");
      // The Worker knows what came back, so its result is there after all.
      await expect(page.locator("article").nth(sent / 3 - 1)).toContainText("sonnetの訳");
    }
    replace = null;
    await all.click();
    await expect(page.locator("#plan")).toHaveText("すべて送りました。");
    expect(count()).toEqual({ deepl: 20, haiku: 20, sonnet: 20 });
  });

  test("kept answers with other words than the Worker's own are not shown either", async ({ page }) => {
    accept(page);
    answer = (name) => name === "sonnet" ? new Response("", { status: 500 }) : null;
    await open(page);
    await page.getByRole("button", { name: "1文だけ試す" }).click();
    await expect(page.locator("#stopped")).toContainText("Sonnet");
    let change;
    for (const path of ["**/start", "**/resume"]) await page.route(path, async (route) => {
      const response = await route.fetch(), data = await response.json();
      if (data.answers) change?.(data.answers.at(-1), data);
      await route.fulfill({ response, json: data });
    });
    for (const make of [(a) => { a.error = "gateway-text"; }, (a) => { a.stop = "gateway-text"; }, (a) => { a.state = "gateway-text"; }, (a, data) => { data.answers = { error: "gateway-text" }; }]) {
      change = make;
      await page.reload();
      await page.getByLabel("合言葉").fill(PASSPHRASE);
      await page.getByRole("button", { name: "開く" }).click();
      await expect(status(page)).toContainText("正しい応答がありませんでした");
      await expect(page.locator("body")).not.toContainText("gateway-text");
    }
    change = null;
    await page.reload();
    await open(page);
    change = (a) => { a.error = "gateway-text"; };
    await page.getByRole("button", { name: "Sonnetを再開する" }).click();
    await expect(status(page)).toContainText("正しい応答がありませんでした");
    await expect(page.locator("body")).not.toContainText("gateway-text");
  });

  test("closed in the middle, the sentence on its way is not sent again and its result is kept", async ({ page }) => {
    accept(page);
    let arrived, finish;
    const sent = new Promise((resolve) => { arrived = resolve; });
    answer = (name) => { if (name === "haiku" && calls.length === 2) { arrived(); return new Promise((resolve) => { finish = () => resolve(null); }); } return null; };
    await open(page);
    await page.getByRole("button", { name: "1文だけ試す" }).click();
    await sent;
    await page.goto("about:blank");
    await open(page);
    await expect(page.locator("article").first()).toContainText("送信中か、結果を受け取れませんでした");
    await expect(page.locator("#summary")).toContainText("＋不明分");
    await page.getByRole("button", { name: "Haikuを再開する" }).click();
    await expect(status(page)).toHaveText("まだ送信中かもしれません。1分ほど待ってから、もう一度押してください。");
    finish();
    await expect.poll(() => ENV.COMPARE_DB.rows("SELECT state FROM compare_answers WHERE service = 'haiku'")).toEqual([{ state: "done" }]);
    await page.getByRole("button", { name: "1文だけ試す" }).click();
    await expect(status(page)).toHaveText("終わりました。");
    await expect(page.locator("article").first()).toContainText("haikuの訳");
    await expect(page.locator("#stopped")).toBeEmpty();
    expect(count()).toEqual({ deepl: 1, haiku: 1, sonnet: 1 });
  });

  test("says what is missing, and sends nothing if it cannot be written down", async ({ page }) => {
    accept(page);
    await page.goto(address);
    await page.getByLabel("合言葉").fill("wrong");
    const enter = page.getByRole("button", { name: "開く" }), one = page.getByRole("button", { name: "1文だけ試す" });
    await enter.click();
    await expect(status(page)).toHaveText("合言葉が違います。");
    env = { ...ENV, COMPARE_PASSPHRASE: "short" };
    await enter.click();
    await expect(status(page)).toContainText("20文字より短い");
    await page.getByLabel("合言葉").fill(PASSPHRASE);
    env = { ...ENV, COMPARE_DB: undefined };
    await enter.click();
    await expect(status(page)).toContainText("データベース（COMPARE_DB）がつながっていません。");
    env = { ...ENV, COMPARE_DB: createLedger() };
    await enter.click();
    await expect(status(page)).toContainText("ほかの表があります。本番のものを選んでいないか");
    env = { ...ENV, DEEPL_API_KEY: "" };
    await open(page);
    await expect(status(page)).toHaveText("DeepLは、キー（DEEPL_API_KEY）が設定されていないため比べません。");
    await expect(page.locator("#plan")).toContainText("40回");
    ENV.COMPARE_DB.broken = true;
    await one.click();
    await expect(status(page)).toContainText("データベースを使えませんでした。");
    ENV.COMPARE_DB.broken = false;
    // The Worker says nothing was sent: it can be tried again.
    await page.route("**/ask", async (route) => { env = { ...env, ANTHROPIC_API_KEY: "" }; await route.continue(); });
    await one.click();
    await expect(status(page)).toContainText("キーが設定されていません。");
    await expect(page.locator("#plan")).toHaveText("比べるサービスがありません。Workerにキーを登録してから、ページを開き直してください。");
    expect(calls).toHaveLength(0);
    await page.unroute("**/ask");
    env = { ...ENV, DEEPL_API_KEY: "" };
    await page.reload();
    await open(page);
    await one.click();
    await expect(status(page)).toHaveText("終わりました。");
    expect(count()).toEqual({ haiku: 1, sonnet: 1 });
  });
});

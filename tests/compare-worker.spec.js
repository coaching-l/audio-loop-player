import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { test, expect } from "@playwright/test";
import worker, { CASES, SERVICES, highestCost, realCost } from "../workers/compare/worker.js";
import { ENGINES, actualCost, aiRequest, deeplRequest, maxCost } from "../workers/translation/worker.js";

// The admin's comparison page and its Worker, run in Node with stand-ins for DeepL and
// Anthropic: no real service is called.
const PASSPHRASE = "correct horse battery staple";
const ENV = { COMPARE_PASSPHRASE: PASSPHRASE, DEEPL_API_KEY: "deepl-secret", ANTHROPIC_API_KEY: "anthropic-secret" };
const USAGE = { input_tokens: 300, output_tokens: 100 };
const claudeAnswer = (text, usage = USAGE) => Response.json({ stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text }], usage });

const realFetch = globalThis.fetch;
let calls, answer;
test.beforeEach(() => {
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
  const post = async (path, body, env = ENV) => {
    const response = await worker.fetch(new Request(`https://compare.example${path}`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }), env);
    return { status: response.status, body: await response.json() };
  };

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
    for (const [env, body, status, error] of [
      [{ ...ENV, COMPARE_PASSPHRASE: undefined }, { ...good, passphrase: undefined }, 503, "passphrase_not_set"],
      [{ ...ENV, COMPARE_PASSPHRASE: "short" }, { ...good, passphrase: "short" }, 503, "passphrase_not_set"],
      [ENV, { ...good, passphrase: `${PASSPHRASE}x` }, 403, "passphrase"], [ENV, { ...good, passphrase: undefined }, 403, "passphrase"],
      [ENV, "null", 403, "passphrase"], [ENV, "not json", 400, "request"],
      [ENV, { ...good, service: "openai" }, 400, "request"], [ENV, { ...good, service: "constructor" }, 400, "request"], [ENV, { ...good, service: ["haiku"] }, 400, "request"],
      [ENV, { ...good, index: CASES.length }, 400, "request"], [ENV, { ...good, index: -1 }, 400, "request"], [ENV, { ...good, index: "0" }, 400, "request"],
      [{ ...ENV, ANTHROPIC_API_KEY: "" }, good, 503, "key_not_set"], [{ ...ENV, ANTHROPIC_API_KEY: "a b" }, good, 503, "key_not_set"],
    ]) expect(await post("/ask", body, env), JSON.stringify(body)).toEqual({ status, body: { error } });
    expect((await post("/start", { passphrase: "wrong" })).status).toBe(403);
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
    const one = async (service) => (await post("/ask", { passphrase: PASSPHRASE, service, index: 0 })).body;
    expect(await one("deepl")).toEqual({ translation: "ディープエルの訳", seconds: expect.any(Number) });
    const sonnet = await one("sonnet");
    expect(sonnet).toMatchObject({ translation: "sonnetの訳", cost: 1600, input: 300, output: 100, outputLimit: 2048 });
    expect(sonnet.stop).toBeUndefined();
    expect(sonnet.highest).toBeGreaterThan(20480);
    for (const [make, expected] of [
      [() => Response.json({ error: { message: "anthropic-secret" } }, { status: 401 }), { error: "401", stop: "費用が不明" }],
      [() => { throw new Error("anthropic-secret"); }, { error: "通信の失敗", stop: "費用が不明" }],
      [() => new Response("anthropic-secret"), { error: "通信の失敗", stop: "費用が不明" }],
      [() => claudeAnswer("", USAGE), { error: "訳なし", cost: 80 }],
      [() => claudeAnswer("訳", null), { translation: "訳", stop: "費用が不明" }],
      [() => claudeAnswer("訳", { input_tokens: 300000, output_tokens: 2048 }), { translation: "訳", stop: "費用が見積もりを超過" }],
    ]) {
      answer = make;
      const result = await one("haiku");
      expect(result).toMatchObject(expected);
      expect(JSON.stringify(result)).not.toContain("secret");
    }
    // Only services with a key are offered.
    const start = (await post("/start", { passphrase: PASSPHRASE }, { ...ENV, DEEPL_API_KEY: "" })).body;
    expect(start.services.map((service) => service.id)).toEqual(["haiku", "sonnet"]);
    expect(start.missing).toEqual([{ label: "DeepL", key: "DEEPL_API_KEY" }]);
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
      }), env);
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

    // Opened again: the results are there, nothing is sent, and the passphrase was not kept.
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }))).not.toContain("correct horse");
    await page.reload();
    await open(page);
    await expect(page.locator("article")).toHaveCount(20);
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

  test("a service with a problem is stopped, the others go on, and nothing is sent twice", async ({ page }) => {
    accept(page);
    answer = (name) => name === "sonnet" ? claudeAnswer("訳", { input_tokens: 9000, output_tokens: 2048 }) : name === "deepl" ? new Response("", { status: 456 }) : null;
    await open(page);
    await page.getByRole("button", { name: "全部比べる" }).click();
    await expect(status(page)).toContainText("終わりました。");
    await expect(status(page)).toContainText("DeepLは、失敗（456）のため止めました。");
    await expect(status(page)).toContainText("Sonnetは、費用が見積もりを超過のため止めました。");
    await expect(status(page)).toContainText("残高を確かめてください");
    expect(count()).toEqual({ deepl: 1, haiku: 20, sonnet: 1 });
    // Pressed again, it goes on from the next sentence: the one that failed is not sent again.
    await page.getByRole("button", { name: "全部比べる" }).click();
    await expect(status(page)).toContainText("終わりました。");
    expect(count()).toEqual({ deepl: 2, haiku: 20, sonnet: 2 });
    expect(new Set(calls.map((call) => JSON.stringify(call.body))).size).toBe(calls.length);
  });

  test("closed in the middle, the sentence on its way is not sent again", async ({ page }) => {
    accept(page);
    let arrived;
    const sent = new Promise((resolve) => { arrived = resolve; });
    answer = (name) => { if (name === "haiku" && calls.length === 2) { arrived(); return new Promise(() => {}); } return null; };
    await open(page);
    await page.getByRole("button", { name: "1文だけ試す" }).click();
    await sent;
    await page.goto("about:blank");
    await open(page);
    await expect(page.locator("article").first()).toContainText("失敗：結果を受け取れませんでした");
    await expect(page.locator("article").first()).toContainText("費用が不明");
    await expect(page.locator("#summary")).toContainText("＋不明分");
    await page.getByRole("button", { name: "1文だけ試す" }).click();
    await expect(status(page)).toHaveText("終わりました。");
    expect(count()).toEqual({ deepl: 1, haiku: 1, sonnet: 1 });
  });

  test("says what is missing, and sends nothing if the results cannot be kept", async ({ page }) => {
    accept(page);
    await page.goto(address);
    await page.getByLabel("合言葉").fill("wrong");
    await page.getByRole("button", { name: "開く" }).click();
    await expect(status(page)).toHaveText("合言葉が違います。");
    env = { ...ENV, COMPARE_PASSPHRASE: "short" };
    await page.getByRole("button", { name: "開く" }).click();
    await expect(status(page)).toContainText("20文字より短い");
    env = { ...ENV, DEEPL_API_KEY: "" };
    await open(page);
    await expect(status(page)).toHaveText("DeepLは、キー（DEEPL_API_KEY）が設定されていないため比べません。");
    await expect(page.locator("#plan")).toContainText("40回");
    // Refused by the Worker before anything was sent: it can be tried again.
    env = { ...ENV, ANTHROPIC_API_KEY: "" };
    await page.getByRole("button", { name: "1文だけ試す" }).click();
    await expect(status(page)).toContainText("キーが設定されていません。");
    await expect(page.locator("#plan")).toContainText("40回");
    env = { ...ENV, DEEPL_API_KEY: "" };
    await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error("full"); }; });
    await page.getByRole("button", { name: "全部比べる" }).click();
    await expect(status(page)).toContainText("保存できないため、送信しませんでした。");
    await expect(page.locator("#plan")).toContainText("40回");
    expect(calls).toHaveLength(0);
  });
});

import { spawnSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test, expect } from "@playwright/test";
import { CANDIDATES, RESULTS, compare, loadCases, main, plan, report } from "../scripts/compare-translations.mjs";

// The comparison script, run in Node against a stand-in: no real DeepL or Anthropic.
test.beforeEach(({}, testInfo) => test.skip(testInfo.project.name !== "chromium", "Runs in Node; once is enough."));
const NAMES = Object.keys(CANDIDATES);
const KEYS = { COMPARE_DEEPL_API_KEY: "deepl-secret", COMPARE_ANTHROPIC_API_KEY: "anthropic-secret" };
const answers = (calls, change = () => null) => async (url, init) => {
  const body = JSON.parse(init.body);
  calls.push({ url, body, headers: init.headers });
  return change(body, calls) ?? (body.text
    ? Response.json({ translations: [{ text: "ディープエルの訳" }] })
    : Response.json({ stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: `訳|${body.model.includes("sonnet") ? "S" : "H"}` }], usage: { input_tokens: 300, output_tokens: 100 } }));
};

test("run as a command: without --live, a key or a readable command, nothing is sent", async () => {
  // A preload that ends the process at the first request.
  const guard = "data:text/javascript,globalThis.fetch=()=>process.exit(99)";
  const run = (...args) => spawnSync(process.execPath, ["--import", guard, "scripts/compare-translations.mjs", ...args], { encoding: "utf8", env: { PATH: process.env.PATH } });
  const preview = run();
  expect(preview.status, preview.stderr).toBe(0);
  expect(preview.stdout).toContain("何も送信していません");
  const noKeys = run("--live");
  expect(noKeys.status).toBe(2);
  expect(noKeys.stdout).toContain("COMPARE_DEEPL_API_KEY、COMPARE_ANTHROPIC_API_KEY");
  expect(run("--live", "--limt", "1").status).toBe(2);
});

test("a command sends exactly what it says, or nothing", async ({}, testInfo) => {
  const directory = pathToFileURL(`${testInfo.outputPath("results")}/`);
  const run = async (...args) => {
    const calls = [], lines = [];
    const status = await main(args, { env: KEYS, fetch: answers(calls), log: (line) => lines.push(line), directory });
    return { status, sent: calls.length, services: new Set(calls.map((call) => call.body.model || "deepl")).size, output: lines.join("\n") };
  };
  for (const args of [["--only", "haiku", "--limit", "1"], ["--only", "haiku", "--limit=1"], ["--only=haiku", "--limit", "1"], ["--only=haiku", "--limit=1"]])
    expect(await run("--live", ...args), args.join(" ")).toMatchObject({ status: 0, sent: 1, services: 1 });
  expect(await run("--live", "--only=haiku,sonnet", "--limit=2")).toMatchObject({ status: 0, sent: 4, services: 2 });
  for (const args of [
    ["--only", "sonnet,sonnet"], ["--only", "haiku", "--only", "sonnet"], ["--limit", "1", "--limit", "2"], ["--live"],
    ["--only", "other"], ["--only", ""], ["--only"], ["--only", "haiku,"], ["--only", "haiku", "sonnet"],
    ["--limit", "0"], ["--limit", "-1"], ["--limit", "1.5"], ["--limit", "1e1"], ["--limit="], ["--limit"],
    ["--limt", "1"], ["-l", "1"], ["haiku"], ["--live=1"], ["--no-live"],
  ]) {
    const result = await run("--live", ...args);
    expect(result, args.join(" ")).toMatchObject({ status: 2, sent: 0 });
    expect(result.output).toContain("何も送信していません");
  }
  expect(await run("--live", "--help")).toMatchObject({ status: 0, sent: 0, output: expect.stringContaining("使い方") });
  expect(await run("--only", "haiku")).toMatchObject({ status: 0, sent: 0 });
});

test("the results stay out of the folder Playwright empties, and are saved answer by answer", async ({}, testInfo) => {
  const root = fileURLToPath(new URL("../", import.meta.url)), folder = relative(root, fileURLToPath(RESULTS));
  expect(folder).toBe("comparison-results");
  expect((await readFile(`${root}.gitignore`, "utf8")).split("\n")).toContain(`${folder}/`);
  expect(relative(testInfo.project.outputDir, fileURLToPath(RESULTS))).toMatch(/^\.\./);

  const path = testInfo.outputPath("results"), directory = pathToFileURL(`${path}/`);
  const saved = async () => JSON.parse(await readFile(`${path}/${(await readdir(path)).find((name) => name.endsWith(".json"))}`, "utf8"));
  const calls = [], before = [];
  const status = await main(["--live", "--only", "haiku", "--limit", "3"], {
    env: KEYS, log: () => {}, directory,
    // What is on disk when each request goes out.
    fetch: async (...args) => { before.push((await saved()).rows.length); return answers(calls)(...args); },
  });
  expect(status).toBe(0);
  expect(before).toEqual([0, 1, 2]);
  const { rows, models } = await saved();
  expect(Object.keys(models)).toEqual(["haiku"]);
  expect(rows[2].answers.haiku).toMatchObject({ translation: "訳|H", inputTokens: 300, outputTokens: 100, microUsd: 80 });
  expect(rows[2].answers.haiku.highestMicroUsd).toBeGreaterThan(80);
  expect(rows[2].answers.haiku.requestBytes).toBeGreaterThan(300);
  // The reference is there for the people who compare; the keys never are.
  const files = (await Promise.all((await readdir(path)).map((name) => readFile(`${path}/${name}`, "utf8")))).join("");
  expect(files).toContain(rows[2].reference);
  expect(files).not.toContain("secret");

  // Results that cannot be saved: nothing is sent.
  const none = [];
  expect(await main(["--live"], { env: KEYS, log: () => {}, directory: pathToFileURL(`${path}/${(await readdir(path))[0]}/`), fetch: answers(none) })).toBe(2);
  expect(none).toHaveLength(0);
});

test("a paid service is not asked again once its cost is unknown or above the estimate", async ({}, testInfo) => {
  const text = [{ type: "text", text: "訳" }];
  for (const [name, usage, stop] of [
    ["unknown", undefined, "費用が不明"], ["broken", { input_tokens: "300", output_tokens: 100 }, "費用が不明"],
    ["over", { input_tokens: 8000, output_tokens: 2048 }, "費用が見積もりを超過"],
  ]) {
    const calls = [], lines = [], path = testInfo.outputPath(name);
    const status = await main(["--live"], {
      env: KEYS, log: (line) => lines.push(line), directory: pathToFileURL(`${path}/`),
      fetch: answers(calls, (body) => body.model?.includes("sonnet") ? Response.json({ stop_reason: "end_turn", content: text, usage }) : null),
    });
    expect(status, name).toBe(1);
    // DeepL and Haiku go on; Sonnet got one request.
    expect(calls.map((call) => call.body.model || "deepl").reduce((all, key) => ({ ...all, [key]: (all[key] || 0) + 1 }), {}), name)
      .toEqual({ deepl: 20, [CANDIDATES.haiku.engine.model]: 20, [CANDIDATES.sonnet.engine.model]: 1 });
    expect(lines.join("\n")).toContain(`${stop}のため、Sonnetへの送信を止めます`);
    const { rows } = JSON.parse(await readFile(`${path}/${(await readdir(path)).find((file) => file.endsWith(".json"))}`, "utf8"));
    // The translation was paid for: it is kept.
    expect(rows[0].answers.sonnet).toMatchObject({ translation: "訳", stop });
    expect(rows[1].answers.sonnet).toBeUndefined();
  }
});

test("the same sentences go to each service as the app sends them, with and without the coaching hint", async () => {
  const cases = await loadCases(), calls = [];
  expect(cases.filter((item) => item.domain === "coaching")).toHaveLength(8);
  expect(cases.filter((item) => item.domain === "general")).toHaveLength(12);
  const rows = await compare({ names: NAMES, cases, env: KEYS, fetch: answers(calls) });
  expect(calls).toHaveLength(60);
  const sent = JSON.stringify(calls.map((call) => call.body));
  for (const item of cases) {
    expect(sent).not.toContain(item.reference);
    for (const check of item.checks) expect(sent).not.toContain(check);
  }
  expect(calls[0].body.context).toContain("This is a coaching dialogue.");
  expect(calls[3].body.context).not.toContain("coaching");
  const [, haiku, sonnet] = calls;
  expect([haiku.body.thinking, sonnet.body.thinking]).toEqual([{ type: "disabled" }, { type: "adaptive" }]);
  expect({ ...sonnet.body, model: 0, thinking: 0 }).toEqual({ ...haiku.body, model: 0, thinking: 0 });
  // Cost from the tokens used, and never above what was shown before sending.
  expect([rows[0].answers.deepl.microUsd, rows[0].answers.haiku.microUsd, rows[0].answers.sonnet.microUsd]).toEqual([undefined, 80, 1600]);
  for (const { name, highestMicroUsd } of plan(NAMES, cases))
    expect(rows.reduce((sum, row) => sum + (row.answers[name].microUsd ?? 0), 0)).toBeLessThanOrEqual(highestMicroUsd);
  // Rounded up, so that what is shown as the highest is not below it.
  const lines = [];
  await main(["--only", "haiku", "--limit", "1"], { log: (line) => lines.push(line) });
  expect(Number(lines[0].match(/\$([\d.]+)$/)[1]) * 1e6).toBeGreaterThanOrEqual(plan(["haiku"], cases.slice(0, 1))[0].highestMicroUsd);
  const text = report(NAMES, rows);
  expect(text).toContain("| Sonnet | 20 / 20 |");
  expect(text).toContain("$0.0320 |");
  expect(text).toContain("訳\\|H");
  expect(text + JSON.stringify(rows)).not.toContain("secret");
});

test("a service that fails once is not asked again; the others go on", async () => {
  const cases = (await loadCases()).slice(0, 3), calls = [];
  const rows = await compare({
    names: NAMES, cases, env: KEYS,
    fetch: answers(calls, (body, all) => {
      if (body.text && all.length > 1) throw new Error("deepl-secret");
      return body.model?.includes("sonnet") ? Response.json({ error: { message: "anthropic-secret" } }, { status: 401 }) : null;
    }),
  });
  expect(calls).toHaveLength(2 + 3 + 1);
  expect(rows.map((row) => row.answers.sonnet?.error)).toEqual(["401 upstream_rejected", undefined, undefined]);
  expect(rows.map((row) => row.answers.deepl?.error)).toEqual([undefined, "connection", undefined]);
  expect(rows.every((row) => row.answers.haiku.translation)).toBe(true);
  const text = report(NAMES, rows);
  expect(text).toContain("（失敗：401 upstream_rejected）");
  expect(text).toContain("（送信せず）");
  expect(text).toContain("＋不明分");
  expect(text + JSON.stringify(rows)).not.toContain("secret");
});

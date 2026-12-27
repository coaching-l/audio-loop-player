import { spawnSync } from "node:child_process";
import { test, expect } from "@playwright/test";
import { CANDIDATES, compare, loadCases, plan, report } from "../scripts/compare-translations.mjs";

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

test("without --live nothing is sent, and the highest cost is shown", async () => {
  // A preload that ends the process at the first request.
  const guard = "data:text/javascript,globalThis.fetch=()=>process.exit(99)";
  const run = (...args) => spawnSync(process.execPath, ["--import", guard, "scripts/compare-translations.mjs", ...args], { encoding: "utf8", env: { PATH: process.env.PATH } });
  const preview = run();
  expect(preview.status, preview.stderr).toBe(0);
  expect(preview.stdout).toContain("何も送信していません");
  // Live without keys, or with a wrong option: refused before anything is sent.
  const noKeys = run("--live");
  expect(noKeys.status).toBe(2);
  expect(noKeys.stderr).toContain("COMPARE_DEEPL_API_KEY、COMPARE_ANTHROPIC_API_KEY");
  for (const args of [["--only", "other"], ["--only"], ["--limit", "0"], ["--limit"]]) expect(run("--live", ...args).status, args.join(" ")).toBe(2);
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

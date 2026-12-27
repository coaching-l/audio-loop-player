// Compares the translation services on the same sentences: the translation, the seconds it
// took and its cost. Never part of the app or CI. Without --live nothing is sent.
//
//   node scripts/compare-translations.mjs                     what would be sent, and its highest cost
//   node scripts/compare-translations.mjs --live [--only haiku,sonnet] [--limit 1]
//
// The requests and the reading of the answers are the Worker's own, so the results are what
// the app would get. Keys come from the environment and are never printed or saved. The
// reference translations are for the people who compare; they are never sent.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { ENGINES, actualCost, aiRequest, deeplRequest, maxCost } from "../workers/translation/worker.js";

const ROOT = new URL("../", import.meta.url);
const TIMEOUT = 12000; // as in the Worker: the app would get no translation after this
const claude = (engine, change = {}) => ({
  engine, key: "COMPARE_ANTHROPIC_API_KEY",
  request(text, key) {
    const call = aiRequest("anthropic", engine, text, key);
    return { ...call, body: JSON.stringify({ ...JSON.parse(call.body), ...change }) };
  },
});
export const CANDIDATES = {
  deepl: { label: "DeepL", engine: ENGINES.deepl, key: "COMPARE_DEEPL_API_KEY", request: deeplRequest },
  haiku: { label: "Haiku", ...claude(ENGINES.anthropic) },
  // Prices in micro-USD per million tokens (checked 2026-12-27). This model cannot turn its
  // thinking off ("disabled" is refused), so it thinks at the lowest effort.
  sonnet: {
    label: "Sonnet",
    ...claude({ ...ENGINES.anthropic, model: "claude-sonnet-5-6", input: 2000000, output: 10000000 }, { thinking: { type: "adaptive" } }),
  },
};

export async function loadCases() {
  const read = async (name) => JSON.parse(await readFile(new URL(`research/coaching-translation/${name}`, ROOT), "utf8"));
  // Coaching sentences are sent with and without the hint; the others only without it.
  return [
    ...(await read("cases.json")).flatMap((item) => [{ ...item, domain: "coaching" }, { ...item, domain: "general" }]),
    ...(await read("general-cases.json")),
  ];
}
const textOf = ({ target, language, before, after, domain }) => ({ source: target, language, before, after, domain });
const costOf = (candidate, body) => (candidate.engine.paid ? maxCost(candidate.engine, body) : 0);

export function plan(names, cases) {
  return names.map((name) => {
    const bodies = cases.map((item) => CANDIDATES[name].request(textOf(item), "-").body);
    return { name, bodies, highestMicroUsd: bodies.reduce((sum, body) => sum + costOf(CANDIDATES[name], body), 0) };
  });
}

// Sends every case to every candidate in turn, one at a time and never twice. A candidate
// that fails once is not asked again.
export async function compare({ names, cases, env, fetch = globalThis.fetch, log = () => {} }) {
  const keys = Object.fromEntries(names.map((name) => [name, (env[CANDIDATES[name].key] || "").trim()]));
  const missing = names.filter((name) => !/^[\x21-\x7e]+$/.test(keys[name])).map((name) => CANDIDATES[name].key);
  if (missing.length) throw new Error(`キーが設定されていません：${[...new Set(missing)].join("、")}`);
  const stopped = new Set(), rows = [];
  for (const item of cases) {
    const row = { id: item.id, source: item.target, domain: item.domain, reference: item.reference, answers: {} };
    rows.push(row);
    for (const name of names) {
      if (stopped.has(name)) continue;
      const call = CANDIDATES[name].request(textOf(item), keys[name]);
      const start = performance.now();
      let answer;
      try {
        const response = await fetch(call.url, {
          method: "POST", redirect: "manual", headers: call.headers, body: call.body, signal: AbortSignal.timeout(TIMEOUT),
        });
        const { translation, error, usage } = await call.read(response);
        answer = translation ? { translation } : { error: `${response.status} ${error}` };
        if (CANDIDATES[name].engine.paid) answer.microUsd = usage ? actualCost(CANDIDATES[name].engine, usage) : null;
      } catch (error) {
        answer = { error: error?.name === "TimeoutError" ? "timeout" : "connection" }; // never the error's own text
      }
      answer.seconds = Math.round(performance.now() - start) / 1000;
      if (answer.error) stopped.add(name);
      row.answers[name] = answer;
      log(`${item.id}（${item.domain}） ${CANDIDATES[name].label}：${answer.error || "OK"} ${answer.seconds}秒`);
    }
  }
  return rows;
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
export function report(names, rows) {
  const cell = (text) => String(text).replace(/\|/g, "\\|").replace(/\s+/g, " ");
  const line = (cells) => `| ${cells.map(cell).join(" | ")} |`;
  const table = (head, body) => [line(head), line(head.map(() => "---")), ...body.map(line)].join("\n");
  const labels = names.map((name) => CANDIDATES[name].label);
  const summary = names.map((name) => {
    const all = rows.map((row) => row.answers[name]).filter(Boolean), good = all.filter((answer) => answer.translation);
    const seconds = good.map((answer) => answer.seconds), costs = all.map((answer) => answer.microUsd ?? 0);
    const unknown = CANDIDATES[name].engine.paid && all.some((answer) => answer.microUsd == null);
    return [CANDIDATES[name].label, `${good.length} / ${rows.length}`,
      seconds.length ? median(seconds).toFixed(2) : "-", seconds.length ? Math.max(...seconds).toFixed(2) : "-",
      `$${(costs.reduce((sum, cost) => sum + cost, 0) / 1e6).toFixed(4)}${unknown ? "＋不明分" : ""}`];
  });
  return [
    "# 翻訳サービスの比較", "", "取得できたことは、訳が良いことを意味しない。訳は人が見て判断する。", "",
    table(["サービス", "取得できた数", "秒数（中央値）", "秒数（最大）", "費用の合計"], summary), "",
    table(["原文", "指定", ...labels, "参考訳"], rows.map((row) => [row.source, row.domain === "coaching" ? "コーチング" : "一般",
      ...names.map((name) => { const a = row.answers[name]; return a ? a.translation || `（失敗：${a.error}）` : "（送信せず）"; }), row.reference])), "",
  ].join("\n");
}

async function main(args) {
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] || "" : null);
  const names = option("--only")?.split(",") ?? Object.keys(CANDIDATES);
  const limit = option("--limit") === null ? Infinity : Number(option("--limit"));
  if (!names.every((name) => Object.hasOwn(CANDIDATES, name)) || !(limit === Infinity || (Number.isInteger(limit) && limit > 0))) {
    console.error(`使い方：--only ${Object.keys(CANDIDATES).join(",")}　--limit 件数`);
    return 2;
  }
  const cases = (await loadCases()).slice(0, limit);
  for (const { name, bodies, highestMicroUsd } of plan(names, cases)) {
    console.log(`${CANDIDATES[name].label}：${bodies.length}回、費用は最大でも $${(highestMicroUsd / 1e6).toFixed(4)}`);
    if (!args.includes("--live")) console.log(bodies.join("\n"));
  }
  if (!args.includes("--live")) { console.log("何も送信していません。送信するには --live を付けます。"); return 0; }
  let rows;
  try {
    rows = await compare({ names, cases, env: process.env, log: console.log });
  } catch (error) { console.error(error.message); return 2; }
  const directory = new URL("test-results/", ROOT), file = `compare-translations-${Date.now()}`;
  await mkdir(directory, { recursive: true });
  await writeFile(new URL(`${file}.json`, directory), JSON.stringify({ at: new Date().toISOString(), models: names.map((name) => [name, CANDIDATES[name].engine.model]), rows }, null, 2) + "\n");
  await writeFile(new URL(`${file}.md`, directory), report(names, rows));
  console.log(fileURLToPath(new URL(`${file}.md`, directory)));
  return rows.some((row) => Object.values(row.answers).some((answer) => answer.error)) ? 1 : 0;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));

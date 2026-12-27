// Compares the translation services on the same sentences: the translation, the seconds it
// took and its cost. Never part of the app or CI. Without --live nothing is sent.
//
//   node scripts/compare-translations.mjs                     what would be sent, and its highest cost
//   node scripts/compare-translations.mjs --live [--only haiku,sonnet] [--limit 1]
//
// A command it cannot read stops it before the first request. A service whose cost is unknown
// or above the estimate is not asked again: this does not go through the Worker's ledger, so
// its budget does not apply here.
//
// The requests and the reading of the answers are the Worker's own, so the results are what
// the app would get. Keys come from the environment and are never printed or saved. The
// reference translations are for the people who compare: they are in the results, never sent.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ENGINES, actualCost, aiRequest, deeplRequest, maxCost } from "../workers/translation/worker.js";

const ROOT = new URL("../", import.meta.url);
// Not test-results/: Playwright empties it at each run, and these answers were paid for.
export const RESULTS = new URL("comparison-results/", ROOT);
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

// Sends every case to every candidate in turn, one at a time and never twice. A candidate that
// fails once, or whose cost is unknown or above the estimate, is not asked again. save() runs
// before the first request and after every answer, so nothing already paid for is lost.
export async function compare({ names, cases, env, fetch = globalThis.fetch, log = () => {}, save = async () => {} }) {
  const keys = Object.fromEntries(names.map((name) => [name, (env[CANDIDATES[name].key] || "").trim()]));
  const missing = names.filter((name) => !/^[\x21-\x7e]+$/.test(keys[name])).map((name) => CANDIDATES[name].key);
  if (missing.length) throw new Error(`キーが設定されていません：${[...new Set(missing)].join("、")}`);
  const stopped = new Set(), rows = [];
  await save(rows);
  for (const item of cases) {
    const row = { id: item.id, source: item.target, domain: item.domain, reference: item.reference, answers: {} };
    rows.push(row);
    for (const name of names) {
      if (stopped.has(name)) continue;
      const { label, engine, request } = CANDIDATES[name];
      const call = request(textOf(item), keys[name]);
      const start = performance.now();
      let answer, usage = null;
      try {
        const response = await fetch(call.url, {
          method: "POST", redirect: "manual", headers: call.headers, body: call.body, signal: AbortSignal.timeout(TIMEOUT),
        });
        const result = await call.read(response);
        usage = result.usage || null;
        answer = result.translation ? { translation: result.translation } : { error: `${response.status} ${result.error}` };
      } catch (error) {
        answer = { error: error?.name === "TimeoutError" ? "timeout" : "connection" }; // never the error's own text
      }
      answer.seconds = Math.round(performance.now() - start) / 1000;
      if (engine.paid) {
        const highestMicroUsd = maxCost(engine, call.body), microUsd = usage ? actualCost(engine, usage) : null;
        // The bytes and tokens are kept to check the estimate itself (ARCHITECTURE 7.3).
        Object.assign(answer, {
          requestBytes: Buffer.byteLength(call.body), inputTokens: usage?.input ?? null, outputTokens: usage?.output ?? null,
          microUsd, highestMicroUsd,
        });
        if (microUsd === null) answer.stop = "費用が不明";
        else if (microUsd > highestMicroUsd) answer.stop = "費用が見積もりを超過";
      }
      row.answers[name] = answer;
      const problem = answer.stop || (answer.error ? "失敗" : "");
      if (problem) stopped.add(name);
      log(`${item.id}（${item.domain}） ${label}：${answer.error || "OK"} ${answer.seconds}秒${problem ? `　${problem}のため、${label}への送信を止めます` : ""}`);
      await save(rows);
    }
  }
  return rows;
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
// Rounded up: an estimate shown as the highest must not be below it.
const dollars = (microUsd) => `$${(Math.ceil(microUsd / 100) / 10000).toFixed(4)}`;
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
      `${dollars(costs.reduce((sum, cost) => sum + cost, 0))}${unknown ? "＋不明分" : ""}`];
  });
  return [
    "# 翻訳サービスの比較", "", "取得できたことは、訳が良いことを意味しない。訳は人が見て判断する。", "",
    table(["サービス", "取得できた数", "秒数（中央値）", "秒数（最大）", "費用の合計"], summary), "",
    table(["原文", "指定", ...labels, "参考訳"], rows.map((row) => [row.source, row.domain === "coaching" ? "コーチング" : "一般",
      ...names.map((name) => { const a = row.answers[name]; return a ? a.translation || `（失敗：${a.error}）` : "（送信せず）"; }), row.reference])), "",
  ].join("\n");
}

const USAGE = `使い方：node scripts/compare-translations.mjs [--live] [--only ${Object.keys(CANDIDATES).join(",")}] [--limit 件数]
--live を付けないと、何も送信しません。`;
// Each option at most once, written "--limit 1" or "--limit=1". Anything else throws: a
// mistake must never turn into more requests than intended.
export function parseCommand(args) {
  const { values, tokens } = parseArgs({
    args, strict: true, allowPositionals: false, tokens: true,
    options: { live: { type: "boolean" }, help: { type: "boolean" }, only: { type: "string" }, limit: { type: "string" } },
  });
  if (new Set(tokens.map((token) => token.name)).size !== tokens.length) throw new Error("repeated option");
  const names = values.only === undefined ? Object.keys(CANDIDATES) : values.only.split(",");
  if (!names.every((name) => Object.hasOwn(CANDIDATES, name)) || new Set(names).size !== names.length) throw new Error("--only");
  if (values.limit !== undefined && !/^[1-9]\d{0,3}$/.test(values.limit)) throw new Error("--limit");
  return { live: values.live === true, help: values.help === true, names, limit: values.limit ? Number(values.limit) : Infinity };
}

// 0: done. 1: some answers are missing, or a cost needs checking. 2: stopped before the end.
export async function main(args, { env = process.env, fetch, log = console.log, directory = RESULTS } = {}) {
  let command;
  try { command = parseCommand(args); } catch {
    log(`指定を読み取れません。何も送信していません。\n${USAGE}`);
    return 2;
  }
  const { live, help, names, limit } = command;
  if (help) { log(USAGE); return 0; }
  const cases = (await loadCases()).slice(0, limit);
  for (const { name, bodies, highestMicroUsd } of plan(names, cases)) {
    log(`${CANDIDATES[name].label}：${bodies.length}回、費用の見積もりは最大 ${dollars(highestMicroUsd)}`);
    if (!live) log(bodies.join("\n"));
  }
  if (!live) { log("何も送信していません。送信するには --live を付けます。"); return 0; }
  const file = `translations-${Date.now()}`, at = new Date().toISOString();
  const models = Object.fromEntries(names.map((name) => [name, CANDIDATES[name].engine.model]));
  const save = async (rows) => {
    await mkdir(directory, { recursive: true });
    await writeFile(new URL(`${file}.json`, directory), JSON.stringify({ at, models, rows }, null, 2) + "\n");
  };
  let rows;
  try {
    rows = await compare({ names, cases, env, fetch, log, save });
  } catch (error) {
    // No key, or the results cannot be saved.
    log(`止めました。${error.message}`);
    return 2;
  }
  await writeFile(new URL(`${file}.md`, directory), report(names, rows));
  log(fileURLToPath(new URL(`${file}.md`, directory)));
  return rows.some((row) => Object.values(row.answers).some((answer) => answer.error || answer.stop)) ? 1 : 0;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2));

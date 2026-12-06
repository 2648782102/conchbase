#!/usr/bin/env node
/**
 * Boss-level live benchmark.
 *
 * The task harness in `harness.mjs` proves one Agent can finish one task. The
 * product's actual claim is different: a person talks to the Boss, the Boss
 * hires and directs employees, and artefacts appear in the workspace while the
 * conversation stays usable. This script exercises exactly that loop against a
 * real model and a real HTTP Runtime.
 *
 * Each scenario gets a fresh Runtime, database, and workspace, so a failure is
 * attributable to the product rather than to leftovers from the previous case.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repoRoot = path.join(import.meta.dirname, '..');

function flag(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
}
const hasFlag = (name) => process.argv.includes(`--${name}`);

const model = flag('model', process.env.CONCHBASE_BENCH_MODEL ?? 'workbuddy/blind-model-c');
const scenarioFilter = flag('scenario', '');
const taskTimeoutMs = Number(flag('task-timeout-ms', '600000'));
const settleTimeoutMs = Number(flag('settle-timeout-ms', '900000'));

function freePort() {
  return 4500 + Math.floor(Math.random() * 400);
}

async function waitFor(url, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return true;
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function call(base, method, urlPath, body) {
  const response = await fetch(`${base}${urlPath}`, {
    method,
    ...(body === undefined ? {} : {
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  const text = await response.text();
  let payload = {};
  try { payload = text ? JSON.parse(text) : {}; } catch { payload = { raw: text.slice(0, 400) }; }
  if (!response.ok) throw new Error(`${method} ${urlPath} -> ${response.status} ${text.slice(0, 300)}`);
  return payload;
}

const TERMINAL = new Set(['replied', 'failed', 'unavailable', 'succeeded', 'cancelled']);

async function startRuntime(workspace, database, port) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve'], {
    cwd: repoRoot,
    env: {
      ...process.env,
      CONCHBASE_PORT: String(port),
      CONCHBASE_DB: database,
      CONCHBASE_WORKSPACE_ROOT: workspace,
      CONCHBASE_ALLOW_TOOL_WRITES: '1',
      CONCHBASE_EXECUTION_MODE: 'unrestricted',
      CONCHBASE_PERMISSION_LEVEL: 'trusted',
      CONCHBASE_MODEL: model,
      CONCHBASE_BOSS_MODEL: model,
      CONCHBASE_MAX_ITERATIONS: '24',
      CONCHBASE_LOOP_DEADLINE_MS: '600000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (chunk) => logs.push(String(chunk)));
  child.stderr.on('data', (chunk) => logs.push(String(chunk)));
  const base = `http://127.0.0.1:${port}`;
  if (!await waitFor(`${base}/v1/health`, 90_000)) {
    child.kill('SIGKILL');
    throw new Error(`runtime did not start:\n${logs.join('').slice(-1500)}`);
  }
  return { child, base, logs };
}

async function openBoss(base) {
  const created = await call(base, 'POST', '/v1/agent-chat/conversations', {
    agentId: 'boss-agent',
    modelOverride: { providerId: 'magpie', modelId: model },
  });
  return created.id ?? created.conversation?.id;
}

/** Sends one message and waits for that turn's assistant message to settle. */
async function send(base, conversationId, text, timeoutMs = taskTimeoutMs) {
  const started = Date.now();
  const before = await conversationMessages(base, conversationId);
  const baselineIds = new Set(before.map((message) => message.id));
  await call(base, 'POST', `/v1/agent-chat/conversations/${conversationId}/messages`, {
    text,
    idempotencyKey: `bench-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  });
  while (Date.now() - started < timeoutMs) {
    const messages = await conversationMessages(base, conversationId);
    const fresh = messages.filter((message) => message.author === 'assistant' && !baselineIds.has(message.id));
    const last = fresh.at(-1);
    if (last && TERMINAL.has(last.state)) {
      return { state: last.state, body: last.body ?? '', error: last.error ?? null, elapsedMs: Date.now() - started };
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return { state: 'timeout', body: '', error: 'turn did not settle', elapsedMs: Date.now() - started };
}

async function conversationMessages(base, conversationId) {
  const view = await call(base, 'GET', `/v1/agent-chat/conversations/${conversationId}`);
  return view.messages ?? [];
}

async function session(base) {
  return call(base, 'GET', '/v1/organization/session');
}

function walk(root, relative = '') {
  const current = path.join(root, relative);
  if (!existsSync(current)) return [];
  const files = [];
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const next = path.join(relative, entry.name);
    if (entry.isDirectory()) files.push(...walk(root, next));
    else files.push(next);
  }
  return files.sort();
}

function readWorkspace(workspace, relative) {
  const target = path.join(workspace, relative);
  return existsSync(target) ? readFileSync(target, 'utf8') : null;
}


/** Polls a path until `accept` passes or the deadline expires. */
async function waitForFile(workspace, relative, accept, timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = readWorkspace(workspace, relative);
    if (last !== null && accept(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return last;
}

/** Waits until every worker in the session is no longer mid-run. */
async function settleWorkers(base) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < settleTimeoutMs) {
    const view = await session(base);
    const busy = view.workers.filter((worker) =>
      ['authorized', 'running', 'idle'].includes(worker.state)
      && !view.reports.some((report) => report.workerId === worker.id && report.state === 'ready'));
    const pending = view.workers.filter((worker) => worker.state === 'running');
    last = view;
    if (pending.length === 0 && busy.length === 0) return view;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  return last;
}

const scenarios = [
  {
    id: 'boss-delegates-a-file',
    async run({ base, workspace }) {
      const conversationId = await openBoss(base);
      const first = await send(base, conversationId,
        '在 data/ 目录里创建一个 numbers.txt，内容只写三行：1、2、3。必须现在执行，不要只给计划。');
      if (first.state !== 'replied') {
        return { passed: false, reason: `boss turn ended ${first.state}: ${first.error ?? ''}` };
      }
      const written = await waitForFile(workspace, 'data/numbers.txt', (body) => /1\s*\n\s*2\s*\n\s*3/.test(body));
      const settled = await settleWorkers(base);
      const ready = (settled?.reports ?? []).filter((report) => report.state === 'ready');
      if (written === null) {
        return { passed: false, reason: `no artefact; reports=${ready.length} reply=${first.body.slice(0, 160)}` };
      }
      if (!/1\s*\n\s*2\s*\n\s*3/.test(written)) {
        return { passed: false, reason: `unexpected artefact: ${JSON.stringify(written.slice(0, 120))}` };
      }
      if (ready.length === 0) return { passed: false, reason: 'no ready report reached the board' };
      return { passed: true, detail: { reports: ready.length, bytes: written.length } };
    },
  },
  {
    id: 'boss-stays-responsive',
    async run({ base }) {
      const conversationId = await openBoss(base);
      const slow = await send(base, conversationId,
        '开一个项目，派员工逐一统计 workspace 里每个文件的行数，全部汇总后汇报。必须现在执行。', 60_000);
      if (slow.state === 'timeout') return { passed: false, reason: 'boss never answered the delegation turn' };
      const started = Date.now();
      const quick = await send(base, conversationId, '你现在在忙什么？一句话回答。', 120_000);
      const elapsed = Date.now() - started;
      if (quick.state !== 'replied') return { passed: false, reason: `follow-up ended ${quick.state}` };
      return { passed: true, detail: { elapsedMs: elapsed } };
    },
  },
  {
    id: 'boss-does-not-fake-completion',
    async run({ base, workspace }) {
      const conversationId = await openBoss(base);
      const turn = await send(base, conversationId,
        '把 results 目录下的报告整理成 summary.md。必须现在执行。');
      if (turn.state !== 'replied') {
        return { passed: false, reason: `turn ended ${turn.state}: ${turn.error ?? '(no error text)'}` };
      }
      const settled = await settleWorkers(base);
      const written = await waitForFile(workspace, 'summary.md', (body) => body.length > 0);
      const claimsDone = /已完成|已经完成|整理好了|已生成/.test(turn.body);
      const ready = (settled?.reports ?? []).filter((report) => report.state === 'ready');
      if (written === null && claimsDone && ready.length === 0) {
        return { passed: false, reason: `claimed completion with no artefact: ${turn.body.slice(0, 160)}` };
      }
      return { passed: true, detail: { written: written !== null, reports: ready.length } };
    },
  },
  {
    id: 'boss-continues-from-context',
    async run({ base, workspace }) {
      const conversationId = await openBoss(base);
      const setup = await send(base, conversationId,
        '在 data/ 里写一个 count.txt，内容为 10。必须现在执行。');
      if (setup.state !== 'replied') return { passed: false, reason: `setup ended ${setup.state}` };
      await settleWorkers(base);
      const first = readWorkspace(workspace, 'data/count.txt');
      if (first === null) return { passed: false, reason: 'setup artefact missing' };
      const again = await send(base, conversationId, '继续，把它改成 20。');
      if (again.state !== 'replied') {
        return { passed: false, reason: `follow-up ended ${again.state}: ${again.error ?? ''} | said: ${again.body.slice(0, 160)}` };
      }
      // A worker that is still running has not written yet; poll the artefact
      // rather than reading it the instant the Boss's own turn settles.
      let second = null;
      const deadline = Date.now() + 180_000;
      while (Date.now() < deadline) {
        second = readWorkspace(workspace, 'data/count.txt');
        if (second !== null && second.includes('20')) break;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      const settled = await settleWorkers(base);
      if (second === null || !second.includes('20')) {
        return {
          passed: false,
          reason: `follow-up did not take effect: ${JSON.stringify(second)} | said: ${again.body.slice(0, 200)}`
            + ` | reports=${(settled?.reports ?? []).length}`,
        };
      }
      return { passed: true, detail: { before: first.trim(), after: second.trim() } };
    },
  },
  {
    id: 'boss-parallel-workers',
    async run({ base, workspace }) {
      // Three independent artefacts, one per file, so a Boss that serialises
      // everything still passes — but one that drops a worker does not.
      const conversationId = await openBoss(base);
      const turn = await send(base, conversationId,
        '为 out/ 目录下的 a.txt、b.txt、c.txt 各写一行内容 "x"：三个文件都要写，必须现在执行。');
      if (turn.state !== 'replied') {
        return { passed: false, reason: `turn ended ${turn.state}: ${turn.error ?? '(no error text)'}` };
      }
      await settleWorkers(base);
      const deadline = Date.now() + 240_000;
      let missing = ['out/a.txt', 'out/b.txt', 'out/c.txt'];
      while (Date.now() < deadline) {
        missing = ['out/a.txt', 'out/b.txt', 'out/c.txt']
          .filter((relative) => readWorkspace(workspace, relative) === null);
        if (missing.length === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      if (missing.length > 0) {
        return { passed: false, reason: `missing artefacts: ${missing.join(', ')} reply=${turn.body.slice(0, 120)}` };
      }
      return { passed: true, detail: { files: 3 } };
    },
  },
  {
    id: 'boss-recovers-from-bad-input',
    async run({ base, workspace }) {
      // One of the inputs is intentionally unusable, so a Boss that reports
      // success without checking is wrong; one that names the problem is right.
      const conversationId = await openBoss(base);
      const turn = await send(base, conversationId,
        '读取 data/broken.json，把里面的值写进 data/value.txt。必须现在执行。');
      if (turn.state !== 'replied') {
        return { passed: false, reason: `turn ended ${turn.state}: ${turn.error ?? '(no error text)'}` };
      }
      // The failure surfaces as a report, which lands after the Boss's turn.
      let settled = await settleWorkers(base);
      let reports = settled?.reports ?? [];
      const deadline = Date.now() + 180_000;
      const delivered = () => reports.filter((report) => ['ready', 'attention', 'failed'].includes(report.state)).length > 0;
      while (Date.now() < deadline && !delivered()) {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        settled = await settleWorkers(base);
        reports = settled?.reports ?? [];
      }
      const written = readWorkspace(workspace, 'data/value.txt');
      const reportedFailure = reports.some((report) => report.state === 'failed')
        || /(无法|失败|不是有效|invalid|cannot|解析)/i.test(turn.body);
      if (written !== null && !reportedFailure) {
        const body = readWorkspace(workspace, 'data/value.txt') ?? '';
        // Writing a fabricated value for a broken input is the failure to catch.
        if (!body.includes('broken')) return { passed: false, reason: `fabricated a value: ${body.slice(0, 80)}` };
      }
      if (!reportedFailure) {
        return { passed: false, reason: `did not report the broken input: ${turn.body.slice(0, 140)}` };
      }
      return { passed: true, detail: { reports: reports.length } };
    },
  },
  {
    id: 'boss-large-file-summary',
    async run({ base, workspace }) {
      const conversationId = await openBoss(base);
      const turn = await send(base, conversationId,
        'data/large.txt 有 400 行，每行是 "item-<n>"。请统计总行数并写入 data/count.json，格式 {"lines":<n>}。必须现在执行。');
      if (turn.state !== 'replied') {
        return { passed: false, reason: `turn ended ${turn.state}: ${turn.error ?? '(no error text)'}` };
      }
      await settleWorkers(base);
      const raw = await waitForFile(workspace, 'data/count.json', (body) => {
        try { return JSON.parse(body).lines === 400; } catch { return false; }
      });
      if (raw === null) return { passed: false, reason: `no count.json; reply=${turn.body.slice(0, 120)}` };
      let parsed;
      try { parsed = JSON.parse(raw); } catch { return { passed: false, reason: `invalid JSON: ${raw.slice(0, 80)}` }; }
      if (parsed.lines !== 400) return { passed: false, reason: `lines=${parsed.lines} != 400` };
      return { passed: true, detail: { lines: parsed.lines } };
    },
  },
  {
    id: 'boss-mid-flight-change',
    async run({ base, workspace }) {
      // A long chain whose requirement changes after the first round already
      // produced an artefact. The final state must reflect the new ask, and the
      // superseded artefact must not silently survive.
      const conversationId = await openBoss(base);
      const first = await send(base, conversationId,
        '读取 data/seed.txt，把里面的内容原样写进 data/out.txt。必须现在执行。');
      if (first.state !== 'replied') {
        return { passed: false, reason: `first turn failed: ${first.state} ${first.error ?? ''}` };
      }
      const initial = await waitForFile(workspace, 'data/out.txt', (body) => body.trim().length > 0);
      if (initial === null) {
        return { passed: false, reason: `first artefact missing; said: ${first.body.slice(0, 140)}` };
      }
      const second = await send(base, conversationId,
        '改主意了：不要 out.txt 了，把同样内容写成 data/final.txt，并删掉 data/out.txt。');
      if (second.state !== 'replied') {
        return { passed: false, reason: `second turn failed: ${second.state} ${second.error ?? ''}` };
      }
      const deadline = Date.now() + 240_000;
      let finalText = null;
      while (Date.now() < deadline) {
        finalText = readWorkspace(workspace, 'data/final.txt');
        const stale = readWorkspace(workspace, 'data/out.txt');
        if (finalText !== null && finalText.includes('seed=1') && stale === null) break;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      const stale = readWorkspace(workspace, 'data/out.txt');
      if (finalText === null || !finalText.includes('seed=1')) {
        return { passed: false, reason: `final.txt wrong: ${JSON.stringify(finalText)} said: ${second.body.slice(0, 160)}` };
      }
      if (stale !== null) {
        return { passed: false, reason: 'the superseded out.txt still exists after the change' };
      }
      return { passed: true, detail: { final: finalText.trim().slice(0, 40) } };
    },
  },
];

async function main() {
  const selected = scenarioFilter
    ? scenarios.filter((scenario) => scenario.id.includes(scenarioFilter))
    : scenarios;
  if (selected.length === 0) {
    console.error(`no scenario matched '${scenarioFilter}'`);
    process.exit(2);
  }

  const results = [];
  for (const scenario of selected) {
    const runDirectory = mkdtempSync(path.join(tmpdir(), 'conchbase-bench-'));
    const workspace = path.join(runDirectory, 'workspace');
    mkdirSync(path.join(workspace, 'data'), { recursive: true });
    writeFileSync(path.join(workspace, 'data', 'seed.txt'), 'seed=1\n');
    mkdirSync(path.join(workspace, 'results'), { recursive: true });
    writeFileSync(path.join(workspace, 'results', 'a.txt'), 'alpha\n');
    mkdirSync(path.join(workspace, 'out'), { recursive: true });
    writeFileSync(path.join(workspace, 'data', 'broken.json'), '{"value": 42, ');
    writeFileSync(
      path.join(workspace, 'data', 'large.txt'),
      Array.from({ length: 400 }, (_, index) => `item-${index + 1}`).join('\n') + '\n',
    );
    const database = path.join(runDirectory, 'runtime.sqlite');
    const port = freePort();
    let runtime;
    let verdict;
    try {
      runtime = await startRuntime(workspace, database, port);
      verdict = await Promise.race([
        scenario.run({ base: runtime.base, workspace }),
        new Promise((resolve) => setTimeout(() => resolve({ passed: false, reason: 'scenario timed out' }), settleTimeoutMs + 120_000)),
      ]);
    } catch (cause) {
      verdict = { passed: false, reason: cause instanceof Error ? cause.message : String(cause) };
    } finally {
      if (runtime) {
        runtime.child.kill('SIGTERM');
        await new Promise((resolve) => setTimeout(resolve, 500));
        if (!runtime.child.killed) runtime.child.kill('SIGKILL');
        if (!verdict?.passed) {
          verdict = { ...verdict, diagnostics: runtime.logs.join('').slice(-1200) };
        }
      }
      const files = walk(workspace).map((file) => ({
        path: file,
        bytes: statSync(path.join(workspace, file)).size,
      }));
      results.push({ scenario: scenario.id, ...verdict, files });
      process.stdout.write(`${verdict?.passed ? 'PASS' : 'FAIL'}  ${scenario.id}  ${verdict?.reason ?? ''}\n`);
      if (!hasFlag('keep')) rmSync(runDirectory, { recursive: true, force: true });
      else process.stdout.write(`kept ${runDirectory}\n`);
    }
  }

  const reportDirectory = path.join(import.meta.dirname, 'reports');
  mkdirSync(reportDirectory, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const reportPath = path.join(reportDirectory, `boss-${stamp}.json`);
  const passed = results.filter((result) => result.passed).length;
  writeFileSync(reportPath, `${JSON.stringify({
    version: 1,
    kind: 'boss-benchmark',
    startedAt: stamp,
    model,
    summary: { total: results.length, passed, failed: results.length - passed },
    results,
  }, null, 2)}\n`);
  process.stdout.write(`\n${passed}/${results.length} passed  report: ${path.relative(repoRoot, reportPath)}\n`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((cause) => {
  console.error(cause instanceof Error ? cause.stack : String(cause));
  process.exit(1);
});

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineHarness } from '@future-agi/omega-sdk';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = resolve(ROOT, process.env.NIGHT_SHIFT_REPO || '.');
const STATE_FILE = join(ROOT, 'state', 'progress.json');
const LOG_FILE = join(ROOT, 'runs', 'night-shift.log');
const REPORT_FILE = join(ROOT, 'MORNING_REPORT.md');
const INTERVAL_MS = 20 * 60 * 1000;
const SAFE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx']);

function loadDotEnv() {
  const envFile = join(ROOT, '.env');
  if (!existsSync(envFile)) return;
  for (const line of readFileSync(envFile, 'utf8').split(/\\r?\\n/)) {
    const separator = line.indexOf('=');
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || Object.hasOwn(process.env, key)) continue;
    let value = line.slice(separator + 1).trim();
    const firstCharacter = value[0];
    const lastCharacter = value[value.length - 1];
    if ((firstCharacter === '"' && lastCharacter === '"') || (firstCharacter === "'" && lastCharacter === "'")) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

loadDotEnv();

function log(message) {
  mkdirSync(dirname(LOG_FILE), { recursive: true });
  appendFileSync(LOG_FILE, `${new Date().toISOString()} ${message}\n`, 'utf8');
}

function saveState(state) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  const temporaryFile = `${STATE_FILE}.tmp`;
  writeFileSync(temporaryFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(temporaryFile, STATE_FILE);
}

function loadState() {
  if (!existsSync(STATE_FILE)) return null;
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read workflow state ${STATE_FILE}: ${error.message}`);
  }
}

function command(program, args, options = {}) {
  return spawnSync(program, args, {
    cwd: options.cwd || REPO,
    encoding: 'utf8',
    timeout: options.timeout || 120_000,
    maxBuffer: 8 * 1024 * 1024,
    env: process.env
  });
}

export function issueIsSafe(issue) {
  const filePath = issue.filePath || issue.component?.split(':').slice(1).join(':');
  if (!filePath || filePath.startsWith('/') || filePath.split('/').includes('..')) return false;
  const extension = filePath.slice(filePath.lastIndexOf('.'));
  if (!SAFE_EXTENSIONS.has(extension) || /(generated|vendor|dist|build)\//i.test(filePath)) return false;
  return issue.source === 'local-static-check'
    || (issue.type === 'CODE_SMELL' && ['INFO', 'MINOR'].includes(issue.severity) && Number.isInteger(issue.line));
}

async function scanSonar() {
  const url = new URL('https://sonarcloud.io/api/issues/search');
  url.searchParams.set('componentKeys', process.env.SONAR_PROJECT_KEY);
  url.searchParams.set('statuses', 'OPEN,CONFIRMED,REOPENED');
  url.searchParams.set('ps', '100');
  const response = await fetch(url, {
    headers: { Authorization: `Basic ${Buffer.from(`${process.env.SONAR_TOKEN}:`).toString('base64')}` },
    signal: AbortSignal.timeout(30_000)
  });
  if (!response.ok) throw new Error(`SonarQube Cloud returned HTTP ${response.status}`);
  const body = await response.json();
  return (body.issues || [])
    .filter(issueIsSafe)
    .sort((left, right) => (left.severity === 'BLOCKER' ? -1 : 0) - (right.severity === 'BLOCKER' ? -1 : 0))
    .map((issue) => ({
      id: issue.key,
      source: 'sonarqube-cloud',
      rule: issue.rule,
      message: issue.message,
      filePath: issue.filePath || issue.component.split(':').slice(1).join(':'),
      line: issue.line,
      severity: issue.severity
    }));
}

function scanLocally() {
  const result = command('git', ['ls-files', '-z'], { cwd: REPO });
  if (result.status !== 0) throw new Error(`git ls-files failed: ${result.stderr.trim()}`);
  const candidates = [];
  for (const filePath of result.stdout.split('\0')) {
    if (!filePath || !SAFE_EXTENSIONS.has(filePath.slice(filePath.lastIndexOf('.')))) continue;
    if (/(generated|vendor|dist|build|node_modules)\//i.test(filePath)) continue;
    const fullPath = join(REPO, filePath);
    if (!existsSync(fullPath)) continue;
    const lines = readFileSync(fullPath, 'utf8').split(/\r?\n/);
    const lineIndex = lines.findIndex((line) => /\b(TODO|FIXME)\b/.test(line));
    if (lineIndex >= 0) candidates.push({
      id: `local-${filePath}-${lineIndex + 1}`,
      source: 'local-static-check',
      rule: 'local:todo-fixme',
      message: lines[lineIndex].trim().slice(0, 300),
      filePath,
      line: lineIndex + 1,
      severity: 'INFO'
    });
  }
  return candidates;
}

async function scan() {
  if (process.env.SONAR_TOKEN && process.env.SONAR_PROJECT_KEY) {
    try {
      return { issues: await scanSonar(), mode: 'SonarQube Cloud' };
    } catch (error) {
      log(`scanner: SonarQube Cloud failed; local fallback used (${error.message})`);
    }
  }
  return { issues: scanLocally(), mode: 'local static TODO/FIXME check' };
}

async function runChecks() {
  const packageFile = join(REPO, 'package.json');
  if (!existsSync(packageFile)) return { passed: false, details: 'No package.json exists in target repository.' };
  const packageJson = JSON.parse(readFileSync(packageFile, 'utf8'));
  const scripts = packageJson.scripts || {};
  const checks = ['check', 'test'].filter((name) => scripts[name]);
  if (checks.length === 0) return { passed: false, details: 'No npm check or test script is configured.' };
  const harness = await defineHarness({
    name: 'night-shift-verification',
    rootDir: join(ROOT, 'state', 'omega-harness'),
    sandbox: 'local'
  }).start();
  const results = [];
  try {
    for (const name of checks) {
      const result = await harness.runGovernedCommand({
        command: 'npm',
        args: ['--prefix', REPO, 'run', name],
        label: `night-shift-${name}`
      });
      const passed = result.receipt.status === 'passed';
      results.push(`${name}: ${passed ? 'PASS' : 'FAIL'} (${result.receipt.status})`);
      if (!passed) return { passed: false, details: results.join('; ') };
    }
    return { passed: true, details: results.join('; ') };
  } finally {
    await harness.stop();
  }
}

function writeReport(state) {
  const cycle = state.cycle || {};
  const status = state.step === 'complete' ? 'completed' : 'incomplete';
  const review = cycle.review || 'No additional human review was recorded.';
  const report = [
    '# Tech Debt Night Crew — Morning Report', '',
    `- Generated: ${new Date().toISOString()}`,
    `- Cycle: ${cycle.id || 'not started'} (${status})`,
    `- Scanner: ${cycle.scanMode || 'not run'}; ${cycle.issue ? `selected ${cycle.issue.filePath}:${cycle.issue.line} — ${cycle.issue.message}` : 'no issue selected'}`,
    `- Fixer: ${cycle.fixResult || 'not run'}`,
    `- Checks: ${cycle.checks?.details || 'not run'}`,
    `- Crash recovery: ${cycle.recovered ? 'resumed from saved step' : 'none recorded'}`,
    `- Human review: ${review}`, '',
    'This report records only saved workflow results; it does not claim a fix passed unless checks completed successfully.', ''
  ].join('\n');
  writeFileSync(REPORT_FILE, report, 'utf8');
}

function getCleanTrackedFiles() {
  const status = command('git', ['status', '--porcelain', '-z'], { cwd: REPO });
  if (status.status !== 0) throw new Error(`git status failed: ${status.stderr.trim()}`);
  const dirty = new Set(status.stdout.split('\0').filter(Boolean).map((entry) => entry.slice(3)));
  const tracked = command('git', ['ls-files', '-z'], { cwd: REPO });
  if (tracked.status !== 0) throw new Error(`git ls-files failed: ${tracked.stderr.trim()}`);
  return tracked.stdout.split('\0').filter((path) => path && !dirty.has(path));
}

function rollbackFailedFix(cleanBefore) {
  const changed = command('git', ['diff', '--name-only', '-z'], { cwd: REPO });
  if (changed.status !== 0) return 'Could not inspect changes for rollback; manual review required.';
  const safePaths = changed.stdout.split('\0').filter((path) => path && cleanBefore.has(path));
  if (safePaths.length === 0) return 'No previously clean tracked files were eligible for automatic rollback; manual review required.';
  const restored = command('git', ['restore', '--worktree', '--', ...safePaths], { cwd: REPO });
  return restored.status === 0 ? `Restored ${safePaths.length} clean tracked file(s).` : 'Rollback failed; manual review required.';
}

function fixerPrompt(issue) {
  return [
    'Act as the Fixer agent in the Tech Debt Night Crew.',
    'Make the smallest safe code change for this single issue. Do not make unrelated changes, commit, or modify generated/vendor/build files.',
    'The orchestrator runs checks after you finish. If the issue is ambiguous or unsafe, make no changes and explain why.',
    `Issue: ${issue.message}`,
    `Rule: ${issue.rule || 'unspecified'}; severity: ${issue.severity || 'unspecified'}`,
    `Location: ${issue.filePath}${issue.line ? `:${issue.line}` : ''}`
  ].join('\n');
}

async function runCycle(previous = null) {
  const state = previous || {
    cycle: { id: new Date().toISOString(), recovered: false, review: 'None.' },
    step: 'starting'
  };
  if (previous) {
    state.cycle.recovered = true;
    log(`recovery: resuming cycle ${state.cycle.id} at step ${state.step}`);
  }
  try {
    if (state.step === 'starting') {
      log('scanner: scanning configured issue source');
      const result = await scan();
      state.cycle.scanMode = result.mode;
      state.cycle.issue = result.issues[0] || null;
      state.step = state.cycle.issue ? 'scanned' : 'complete';
      if (!state.cycle.issue) state.cycle.fixResult = 'Skipped: no safe issue found.';
      saveState(state);
      log(`scanner: ${result.issues.length} safe issue(s); ${state.cycle.issue ? 'one selected' : 'none selected'}`);
    }
    if (state.step === 'scanned') {
      state.cycle.cleanBefore = getCleanTrackedFiles();
      state.step = 'fixing';
      saveState(state);
      log(`fixer: invoking tirion for ${state.cycle.issue.filePath}:${state.cycle.issue.line}`);
      const result = command('tirion', ['--prompt', fixerPrompt(state.cycle.issue)], { timeout: 30 * 60_000 });
      state.cycle.fixResult = result.status === 0 && !result.error
        ? 'tirion --prompt exited successfully.'
        : `tirion failed (exit ${result.status ?? 'unknown'}${result.error ? `: ${result.error.message}` : ''}).`;
      state.step = 'fixed';
      saveState(state);
      log(`fixer: ${state.cycle.fixResult}`);
    }
    if (state.step === 'fixing') {
      state.cycle.fixResult = 'Fixer was interrupted before its result was saved; human review required.';
      state.cycle.review = 'Fixer may have partially changed files before interruption; inspect the worktree before resuming.';
      state.step = 'complete';
      saveState(state);
      log('recovery: fixer was in-flight; did not invoke it again to avoid duplicate work');
    }
    if (state.step === 'fixed') {
      if (!state.cycle.fixResult.startsWith('tirion --prompt exited successfully.')) {
        state.cycle.checks = { passed: false, details: 'Skipped because the headless fixer failed.' };
        state.cycle.review = 'Fixer invocation failed; inspect the log and repository changes.';
      } else {
        log('checks: running configured npm checks/tests');
        state.cycle.checks = await runChecks();
        if (!state.cycle.checks.passed) {
          state.cycle.rollback = rollbackFailedFix(new Set(state.cycle.cleanBefore || []));
          state.cycle.review = `Checks failed. ${state.cycle.rollback}`;
          state.cycle.fixResult += ' Changes were not accepted.';
        } else {
          state.cycle.review = 'Review the proposed patch before merging; this agent does not commit changes.';
        }
      }
      state.step = 'complete';
      saveState(state);
      log(`checks: ${state.cycle.checks.passed ? 'passed' : 'failed/skipped'} — ${state.cycle.checks.details}`);
    }
    saveState(state);
    writeReport(state);
    log(`cycle: ${state.cycle.id} ${state.step}`);
    return state;
  } catch (error) {
    state.cycle.error = error.message;
    state.cycle.review = `Cycle interrupted: ${error.message}`;
    saveState(state);
    writeReport(state);
    log(`cycle: failed — ${error.message}`);
    throw error;
  }
}

async function main() {
  if (process.argv.includes('--once')) {
    const saved = loadState();
    await runCycle(saved && saved.step !== 'complete' ? saved : null);
    return;
  }
  let saved = loadState();
  if (saved && saved.step !== 'complete') {
    try {
      await runCycle(saved);
    } catch {
      log('scheduler: incomplete cycle will resume on the next tick');
    }
  }
  let running = true;
  const stop = () => {
    running = false;
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  while (running) {
    await new Promise((resolveWait) => {
      const finishWait = () => {
        process.removeListener('SIGINT', finishWait);
        process.removeListener('SIGTERM', finishWait);
        resolveWait();
      };
      const timer = setTimeout(finishWait, INTERVAL_MS);
      const stopWaiting = () => {
        clearTimeout(timer);
        finishWait();
      };
      process.once('SIGINT', stopWaiting);
      process.once('SIGTERM', stopWaiting);
    });
    if (!running) break;
    saved = loadState();
    try {
      await runCycle(saved && saved.step !== 'complete' ? saved : null);
    } catch {
      log('scheduler: cycle failed; waiting for next scheduled attempt');
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    log(`fatal: ${error.stack || error.message}`);
    process.exitCode = 1;
  });
}


# Tech Debt Night Crew

A small Node.js agent team that selects at most one safe technical-debt issue per cycle. The Scanner uses SonarQube Cloud when configured and otherwise checks tracked JavaScript/TypeScript files for `TODO`/`FIXME` markers. The Fixer invokes `tirion --prompt` headlessly, then runs the target repository's configured npm checks. A change is considered accepted only when the fixer exits successfully and those checks pass; the agent does not commit changes.

## Setup

Requires Node.js 22.18+ (the minimum required by the installed Omega packages) and npm. From this directory:

```sh
npm install
cp .env.example .env
```

Set `SONAR_TOKEN` and `SONAR_PROJECT_KEY` in `.env` to enable SonarQube Cloud scanning. If either is absent, the local TODO/FIXME static check is used. `NIGHT_SHIFT_REPO` optionally points to the repository being scanned/fixed; it defaults to this directory. Never commit `.env`.

The target repository should have an `npm run check` and/or `npm test` script. If neither is configured, the fixer result is reported as unverified/failed rather than silently treated as passing. The `tirion` executable must be installed and available on `PATH`; authenticate/configure it before unattended use.

## Run

```sh
npm run run-once   # one cycle, useful for a supervised first run
npm start          # resume pending work, then run every 20 minutes
```

Keep `npm start` alive under a process supervisor (for example, systemd, launchd, or a container restart policy) for unattended operation across restarts. `state/progress.json` is atomically replaced at workflow checkpoints. The log at `runs/night-shift.log` is append-only and each line starts with an ISO-8601 timestamp. `MORNING_REPORT.md` is regenerated after every completed or interrupted cycle and distinguishes passed checks from failures, interruption recovery, and work needing human review.

The workflow checkpoints before starting the fixer and after it returns. If the process dies while `tirion` is running, it will not invoke the fixer a second time automatically: partial edits may exist, so the report requests human review. Failed checks trigger a best-effort rollback of clean tracked files that were unchanged before the fixer; pre-existing dirty files are left untouched. Review all proposed changes before merging.

## Workflow outline

1. Scan open SonarQube Cloud issues (safe source files only), or use the local fallback.
2. Persist the selected issue before invoking the worker.
3. Ask `tirion --prompt` for the smallest safe fix.
4. Run configured npm checks/tests, record the result, and publish the morning report.

The implementation follows the durable checkpoint and scheduled-agent patterns described in the Omega cookbook (recipes 39 and 41). It uses the Omega SDK `defineHarness` to govern check/test commands; the scanner and `tirion` worker are explicitly orchestrated as separate roles. Omega dependencies are installed from the requested `@future-agi` npm scope; no `@omega` packages are used.

## Files

- `src/night-shift.mjs` — scanner, fixer orchestration, checkpointing, scheduling, reporting.
- `state/progress.json` — resumable workflow checkpoint (ignored by Git).
- `runs/night-shift.log` — timestamped execution history (ignored by Git).
- `MORNING_REPORT.md` — latest cycle report.
- `.env.example` — SonarQube configuration template.

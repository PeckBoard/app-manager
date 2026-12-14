// Install/remove jobs. On a REMOTE target a catalog command is launched
// detached over SSH (nohup, output redirected to a logfile, PID captured) so
// app_install/app_remove return immediately instead of blocking for the
// lifetime of the plugin call — there is no core-side job/process-tracking
// primitive, so this state machine is entirely plugin-managed via the store.
//
// On the LOCAL host a plugin program cannot outlive its call (Peckboard kills
// its process group when the call ends, and its private temp dir is removed),
// so a local scripted job (a removal) runs to completion inside the launching
// call and its output is kept on the job record (`result` + `log`); the next
// poll settles it exactly like a remote job (see localJobRecord / pollJob).
//
// The pure script-building/parsing functions below need no host at all and
// are unit-tested directly; createJob/getJob/currentJobFor/pollJob touch the
// store and exec.ts, same split as ssh-fleet's hosts.ts.

import { nextSeq } from "./counter";
import { PackageManager } from "./distro";
import { storeGet, storePut } from "./host";
import { ExecOutcome, runOnTarget } from "./exec";
import { TargetRecord } from "./targets";

const JOBS_COLLECTION = "jobs";
const CURRENT_COLLECTION = "current_job";
const STATUS_POLL_TIMEOUT_SECS = 20;

/** How long a local job may run inside its launching call. The call deadline
 * is 300 s; the distro probe before and the store writes after need the
 * rest. */
export const LOCAL_JOB_TIMEOUT_SECS = 240;
const LOCAL_LOG_LINES = 200;

const EXIT_SENTINEL_PREFIX = "PECKBOARD_EXIT:";
const RUNNING_SENTINEL = "PECKBOARD_RUNNING";
const EXITED_SENTINEL = "PECKBOARD_EXITED";

/** `upgrade` is always an AI-session job on the local host (see
 * installSession.ts's startSessionUpgrade). */
export type JobAction = "install" | "remove" | "upgrade";
export type JobStatus = "running" | "succeeded" | "failed";

export interface JobRecord {
  id: string;
  target_id: string;
  app_id: string;
  action: JobAction;
  pid: number;
  logfile: string;
  status: JobStatus;
  exit_code?: number | null;
  /** Install jobs: the package manager whose snapshot bracket wraps the
   * recipe (null = no bracket) and which recipe was chosen — set at launch,
   * consumed when the job settles (see provenance.ts). */
  pm?: PackageManager | null;
  method?: PackageManager | "vendor" | "pip";
  /** How the job runs: a detached script (default for records that predate
   * the field) or a temporary AI install session (see installSession.ts).
   * Session jobs have no pid and no logfile of their own — progress is the
   * session's slim event tail, and the snapshot bracket is taken by the
   * plugin around the session's lifetime instead of inside a script. */
  kind?: "script" | "session";
  /** Session jobs: the temp session performing the install. */
  session_id?: string;
  /** Session jobs: the account-qualified model the session runs on. */
  model?: string;
  /** Session jobs: the event-log cursor consumed so far. */
  last_seq?: number;
  /** Session jobs: rendered tool-level activity lines (bounded; event kinds
   * and tool names only — event payloads are never available to plugins). */
  activity?: string[];
  /** Session jobs: total events observed so far. */
  events_total?: number;
  /** Session jobs: the session is waiting on a user answer (askpass or a
   * permission question) — surfaced so the page can say "open the session". */
  question_open?: boolean;
  /** Session jobs: one-sentence outcome note (why it failed, how it ended). */
  message?: string;
  /** Upgrade jobs: the app's probed version line when the upgrade started,
   * and the one re-probed when it settled. The outcome is decided by
   * comparing these two, never by the agent's own account of the run. */
  version_before?: string | null;
  version_after?: string | null;
  /** Local script jobs: how the run ended, recorded by the launching call
   * (the run is over before the job is first polled). */
  result?: { exit_code: number | null; ok: boolean };
  /** Local script jobs: the tail of the run's output. */
  log?: string;
}

// --- pure: script building/parsing ----------------------------------------

export function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function logPathFor(jobId: string): string {
  return `/tmp/peckboard-lam-${jobId}.log`;
}

/**
 * Wrap a catalog command so it runs detached, with stdout+stderr redirected
 * to `logPath` and its exit code recorded as a trailing sentinel line (see
 * parseStatusOutput). POSIX single-quote escaping makes this safe regardless
 * of what `command` or `logPath` contain — no shell injection risk even
 * though the outer script is built by string concatenation.
 */
export function buildBackgroundScript(
  command: string,
  logPath: string,
): string {
  const inner = `${command}; echo ${EXIT_SENTINEL_PREFIX}$?`;
  return `nohup sh -c ${shQuote(inner)} > ${shQuote(logPath)} 2>&1 < /dev/null & echo $!`;
}

/** The combined poll script app_status runs: is the pid still alive, plus
 * the tail of the logfile. */
export function buildStatusScript(pid: number, logPath: string): string {
  return (
    `if kill -0 ${pid} 2>/dev/null; then echo ${RUNNING_SENTINEL}; ` +
    `else echo ${EXITED_SENTINEL}; fi; tail -n 200 ${shQuote(logPath)} 2>/dev/null`
  );
}

export interface ParsedStatus {
  running: boolean;
  tail: string;
  exitCode: number | null;
}

/** Parse buildStatusScript's stdout: the running flag, the exit code (if the
 * completion sentinel is present), and the log tail with sentinel lines
 * stripped out. */
export function parseStatusOutput(raw: string): ParsedStatus {
  let running = false;
  let exitCode: number | null = null;
  const kept: string[] = [];
  for (const line of raw.split("\n")) {
    if (line === RUNNING_SENTINEL) {
      running = true;
      continue;
    }
    if (line === EXITED_SENTINEL) {
      running = false;
      continue;
    }
    if (line.startsWith(EXIT_SENTINEL_PREFIX)) {
      const n = Number(line.slice(EXIT_SENTINEL_PREFIX.length));
      exitCode = Number.isFinite(n) ? n : null;
      continue;
    }
    kept.push(line);
  }
  return { running, tail: kept.join("\n").trim(), exitCode };
}

/**
 * Fold a poll result into the job's next status. A pid that's gone but left
 * no exit sentinel is a crash (killed, OOM, host reboot) — reported as
 * failed rather than silently left "running" forever.
 */
export function deriveJobState(parsed: ParsedStatus): JobStatus {
  if (parsed.running) return "running";
  if (parsed.exitCode === 0) return "succeeded";
  return "failed";
}
/** Appended to a failed local run's log when the sandbox was the reason. */
export const LOCAL_SANDBOX_NOTE =
  "App Manager runs local removals as sandboxed plugin programs: they cannot become root (sudo), and they " +
  "can write only to the calling session's folder and a temporary directory. Remove the app by hand, or " +
  "have the operator allow App Manager to run programs unsandboxed in Settings → Plugins → App Manager.";

const SANDBOX_REFUSAL =
  /no new privileges|Permission denied|Read-only file system|Operation not permitted/i;

/**
 * Fold a local job's finished run into its record: the exit code and the
 * last lines of its output (stdout, then stderr). The status stays
 * "running" so the next poll settles it like any other job (provenance,
 * dependency refresh — see appState in tools.ts). A failed run that hit the
 * sandbox gets a line saying why and what to do.
 */
export function localJobRecord(job: JobRecord, res: ExecOutcome): JobRecord {
  const out = [res.stdout.trimEnd(), res.stderr.trimEnd()]
    .filter(Boolean)
    .join("\n");
  const ok = res.ok && !res.timedOut;
  const notes: string[] = [];
  if (res.timedOut) {
    notes.push(
      `(stopped: the run took longer than ${LOCAL_JOB_TIMEOUT_SECS} s)`,
    );
  }
  if (!ok && SANDBOX_REFUSAL.test(out)) notes.push(LOCAL_SANDBOX_NOTE);
  const log = [out.split("\n").slice(-LOCAL_LOG_LINES).join("\n"), ...notes]
    .filter(Boolean)
    .join("\n");
  return { ...job, result: { exit_code: res.exitCode, ok }, log };
}

// --- store-backed job records -----------------------------------------------

function mintJobId(): string {
  return "j" + nextSeq("job_seq");
}

function currentKey(targetId: string, appId: string): string {
  return `${targetId}:${appId}`;
}
export function createJob(
  targetId: string,
  appId: string,
  action: JobAction,
  meta: Pick<
    JobRecord,
    | "pm"
    | "method"
    | "kind"
    | "session_id"
    | "model"
    | "last_seq"
    | "version_before"
  > = {},
): JobRecord {
  const id = mintJobId();
  const job: JobRecord = {
    id,
    target_id: targetId,
    app_id: appId,
    action,
    pid: 0,
    logfile: logPathFor(id),
    status: "running",
    ...meta,
  };
  storePut(JOBS_COLLECTION, job.id, job);
  storePut(CURRENT_COLLECTION, currentKey(targetId, appId), job.id);
  return job;
}

export function getJob(id: string): JobRecord | null {
  return (storeGet(JOBS_COLLECTION, id) as JobRecord) ?? null;
}

export function currentJobFor(
  targetId: string,
  appId: string,
): JobRecord | null {
  const id = storeGet(CURRENT_COLLECTION, currentKey(targetId, appId)) as
    | string
    | null;
  return id ? getJob(id) : null;
}

export function putJob(job: JobRecord): void {
  storePut(JOBS_COLLECTION, job.id, job);
}

/**
 * Poll a running job's live state on its target and persist any change.
 * Always re-tails the log (cheap) even for an already-finished job, so
 * app_status can keep showing recent output; the pid-liveness check and
 * status transition only apply while the job is still "running".
 */
export function pollJob(
  target: TargetRecord,
  job: JobRecord,
): { job: JobRecord; tail: string } {
  if (job.result) {
    // A local job: it already ran to completion in its launching call.
    const tail = job.log ?? "";
    if (job.status !== "running") return { job, tail };
    const updated: JobRecord = {
      ...job,
      status: job.result.ok ? "succeeded" : "failed",
      exit_code: job.result.exit_code,
    };
    putJob(updated);
    return { job: updated, tail };
  }
  const res = runOnTarget(
    target,
    buildStatusScript(job.pid, job.logfile),
    STATUS_POLL_TIMEOUT_SECS,
  );
  const parsed = parseStatusOutput(res.stdout);
  if (job.status !== "running") {
    return { job, tail: parsed.tail };
  }
  const status = deriveJobState(parsed);
  if (status !== job.status) {
    const updated: JobRecord = { ...job, status, exit_code: parsed.exitCode };
    putJob(updated);
    return { job: updated, tail: parsed.tail };
  }
  return { job, tail: parsed.tail };
}

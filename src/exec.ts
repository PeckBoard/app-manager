// The target abstraction: one interface, two implementations, so every
// catalog entry runs the same way regardless of where it runs.
//   - local:  exec_any, via `sh -c <script>`, as a sandboxed plugin program
//             (Peckboard's plugin exec profile: cleared environment, private
//             temp dir, `HOME` = the real home (`exec-real-home`), reads
//             limited to system locations and the granted `paths` (the app
//             install dirs under the home directory and the package
//             databases), writes to the caller's folder and the temp dir, no
//             network; the
//             program's process group is killed when the call ends).
//   - remote: the ssh host functions, authenticating with a vault key_id.

import { errMsg } from "./verdict";
import { execAny, sshExec } from "./host";
import { TargetRecord, toConn } from "./targets";

export interface ExecOutcome {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Either output stream hit the host's capture cap — the text is incomplete. */
  truncated: boolean;
}

/** Core's refusal when the caller's folder (or a granted write path) is `/`,
 * the home directory or an ancestor of it (peckboard
 * `sandbox::plugin_exec::check_writable_roots`). */
const REFUSED_FOLDER =
  /running programs is refused: (the caller's folder|the granted write path) '[^']*' is (your home directory|the root of the filesystem|a folder that contains your home directory)/;

/** Core's refusal on a system without a sandbox for plugin programs
 * (`sandbox::plugin_exec::confinement_for`). */
const NO_SANDBOX = /running programs is refused: this system has no sandbox/;

const SETTINGS_HINT =
  "have the operator allow App Manager to run programs unsandboxed in Settings → Plugins → App Manager";

/**
 * Turn the host's error for a refused local program into a message that says
 * what happened and what to do. Any other error is returned unchanged.
 */
export function explainLocalExecError(message: string): string {
  if (REFUSED_FOLDER.test(message)) {
    return (
      "App Manager could not run its check on the local host: Peckboard refuses plugin programs while the " +
      "calling session's folder is your home directory or the root of the filesystem, because a program " +
      "could change shell start-up files there. Run this from a session in a project folder (or from the " +
      `App Manager page in the sidebar), or ${SETTINGS_HINT}. (Peckboard: ${message})`
    );
  }
  if (NO_SANDBOX.test(message)) {
    return (
      "App Manager could not run its check on the local host: this system has no sandbox for plugin " +
      `programs, so Peckboard refuses them. To use the local host, ${SETTINGS_HINT}. (Peckboard: ${message})`
    );
  }
  return message;
}

export function runOnTarget(
  target: TargetRecord,
  script: string,
  timeoutSecs?: number,
): ExecOutcome {
  if (target.kind === "local") {
    let res;
    try {
      res = execAny("sh", ["-c", script], timeoutSecs);
    } catch (e) {
      throw new Error(explainLocalExecError(errMsg(e)));
    }
    return {
      ok: res.exit_code === 0,
      exitCode: res.exit_code,
      stdout: res.stdout,
      stderr: res.stderr,
      timedOut: res.timed_out,
      truncated: res.stdout_truncated || res.stderr_truncated,
    };
  }

  const res = sshExec(toConn(target), script, timeoutSecs);
  return {
    ok: res.ok && res.exit_code === 0,
    exitCode: res.exit_code,
    stdout: res.stdout,
    stderr: res.stderr,
    timedOut: res.timed_out,
    truncated: res.stdout_truncated || res.stderr_truncated,
  };
}

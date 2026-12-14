// The Peckboard host functions this plugin calls, through the component SDK.
// `hostCall` throws `HostError` on a denial (`denied: …`), a failed operation
// or an `{"error": …}` reply. Calls stay inside functions so the pure modules
// that import these helpers load under vitest (tests install fakes with
// `setHostFunctionsForTesting`, see test/hostShim.ts). See
// peckboard/src/plugin/api in the core repo for the host side.

import { hostCall } from "peckboard-plugin-sdk";

export { hostCall };

// --- plugin store (capability `store`) -------------------------------------

export function storePut(collection: string, key: string, data: unknown): void {
  hostCall("peckboard_store_put", { collection, key, data });
}

export function storeGet(collection: string, key: string): any {
  const result = hostCall("peckboard_store_get", { collection, key });
  return result?.value ?? null;
}

export function storeList(
  collection: string,
): Array<{ key: string; value: any }> {
  const result = hostCall("peckboard_store_list", { collection });
  return result?.items ?? [];
}

export function storeDelete(collection: string, key: string): void {
  hostCall("peckboard_store_delete", { collection, key });
}

// --- programs (capability `exec.any`; `exec-real-home`, `paths`) ----------

export interface ExecResult {
  exit_code: number | null;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  timed_out: boolean;
}

export function execAny(
  command: string,
  args: string[],
  timeoutSecs?: number,
): ExecResult {
  const input: any = { command, args };
  if (typeof timeoutSecs === "number") input.timeout_secs = timeoutSecs;
  return hostCall("peckboard_exec_any", input) as ExecResult;
}

// --- ssh (capability `ssh`, hosts `*`; `ssh-keys` for a vault key_id) ----

export type SshAuth =
  | { password: string }
  | { private_key: string; passphrase?: string }
  | { key_id: string };

export interface SshConn {
  host: string;
  port: number;
  username: string;
  auth: SshAuth;
  known_host?: string;
  connect_timeout_secs?: number;
}

export interface SshExecResult {
  ok: boolean;
  exit_code: number | null;
  stdout: string;
  stderr: string;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  timed_out: boolean;
  server_fingerprint: string;
  started_at: string;
  finished_at: string;
  duration_ms: number;
}
export function sshExec(
  conn: SshConn,
  command: string,
  timeoutSecs?: number,
): SshExecResult {
  const input: any = { ...conn, command };
  if (typeof timeoutSecs === "number") input.timeout_secs = timeoutSecs;
  return hostCall("peckboard_ssh_exec", input) as SshExecResult;
}

// --- ssh key vault (capability `ssh-keys`) --------------------------------

export interface SshKeyListItem {
  id: string;
  name: string;
  key_type: string;
  fingerprint: string;
  has_passphrase: boolean;
  created_at: string;
}

export function sshKeyList(): SshKeyListItem[] {
  const result = hostCall("peckboard_ssh_key_list", {});
  return result?.keys ?? [];
}
// --- sessions (capabilities `models`, `sessions-write`, `sessions-read`) —
// the AI-session install flow (see installSession.ts) ------------------------
// session_read) — the AI-session install flow (see installSession.ts) -------

/** One selectable model from `peckboard_list_models`. The host filters to
 * thinking-capable models server-side; `id` is the account-qualified id
 * (`provider:model[@account]`) sessions are created with. */
export interface ModelChoice {
  id: string;
  display_name: string;
  provider: string;
  account_id: string | null;
  thinking: boolean;
  tier: number;
}

export function listModels(): ModelChoice[] {
  const result = hostCall("peckboard_list_models", {});
  return result?.models ?? [];
}

export interface CreateSessionInput {
  name: string;
  model: string;
  is_temp: boolean;
  folder_path?: string;
  folder_name?: string;
}

/** Returns the created session's id. */
export function createSession(input: CreateSessionInput): string {
  const result = hostCall("peckboard_create_session", input);
  const id = result?.session?.id;
  if (typeof id !== "string" || !id) {
    throw new Error("session creation returned no session id");
  }
  return id;
}

export function dispatchCapture(sessionId: string, prompt: string): void {
  hostCall("peckboard_dispatch_capture", { session_id: sessionId, prompt });
}

export interface SessionEventBrief {
  seq: number;
  kind: string;
  name: string | null;
}

/** Slim event tail — `{seq, kind, name}` only, never payloads. */
export function sessionEvents(
  sessionId: string,
  afterSeq: number,
  limit?: number,
): { events: SessionEventBrief[]; latest_seq: number | null } {
  const input: any = { session_id: sessionId, after_seq: afterSeq };
  if (typeof limit === "number") input.limit = limit;
  const result = hostCall("peckboard_session_events", input);
  return {
    events: result?.events ?? [],
    latest_seq: result?.latest_seq ?? null,
  };
}

/** Whether a session row still exists (a temp session vanishes when its
 * tab is closed) — via the ungated-by-scope brief listing. */
export function sessionExists(sessionId: string): boolean {
  const result = hostCall("peckboard_list_sessions_brief", {});
  const sessions: any[] = result?.sessions ?? [];
  return sessions.some((s) => s && s.session_id === sessionId);
}

/** The trusted scope core resolved for this call; `authority` is true for
 * an authenticated plugin-UI request, false for an MCP tool invocation. */
export function callerScope(): {
  folder_id: string | null;
  authority: boolean;
} {
  const result = hostCall("peckboard_caller_scope", {});
  return {
    folder_id: result?.folder_id ?? null,
    authority: result?.authority === true,
  };
}

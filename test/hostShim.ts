// Shared fake Peckboard host for vitest: installs fake host functions through
// the SDK's `setHostFunctionsForTesting` (same names and JSON shapes the
// component imports), backed by a plain object store. A mock may THROW a
// string to simulate a failed host call — `denied: …` is what the capability
// guard says when the operator's grant is narrower than the manifest; the SDK
// turns it into a `HostError`, exactly as inside the component.

import { setHostFunctionsForTesting } from "peckboard-plugin-sdk";

export type Store = Record<string, Record<string, any>>;

export interface HostMocks {
  execAny?: (input: {
    command: string;
    args: string[];
    timeout_secs?: number;
  }) => any;
  sshExec?: (input: any) => any;
  sshKeyList?: () => any;
  listModels?: () => any;
  createSession?: (input: any) => any;
  dispatchCapture?: (input: any) => any;
  sessionEvents?: (input: any) => any;
  listSessionsBrief?: () => any;
  callerScope?: () => any;
  /** Host functions (without the `peckboard_` prefix) that answer with
   * `denied: <name> is not granted`, as the guard does for a narrower grant. */
  denied?: string[];
}

/** Every host function the plugin calls (without the `peckboard_` prefix). */
export const HOST_FUNCTIONS = [
  "store_get",
  "store_put",
  "store_list",
  "store_delete",
  "exec_any",
  "ssh_exec",
  "ssh_key_list",
  "list_models",
  "create_session",
  "dispatch_capture",
  "session_events",
  "list_sessions_brief",
  "caller_scope",
] as const;

/** Every host call made since the last `installHost`, in order. */
export const hostCalls: { name: string; input: any }[] = [];

export function installHost(store: Store, mocks: HostMocks = {}): Store {
  hostCalls.length = 0;
  const fns: Record<string, (input: any) => any> = {
    store_get: ({ collection, key }) => ({
      value: store[collection]?.[key] ?? null,
    }),
    store_put: ({ collection, key, data }) => {
      (store[collection] ||= {})[key] = data;
      return { ok: true };
    },
    store_list: ({ collection }) => ({
      items: Object.entries(store[collection] ?? {}).map(([key, value]) => ({
        key,
        value,
      })),
    }),
    store_delete: ({ collection, key }) => {
      if (store[collection]) delete store[collection][key];
      return { ok: true };
    },
    exec_any: (input) =>
      mocks.execAny
        ? mocks.execAny(input)
        : { error: "no execAny mock installed" },
    ssh_exec: (input) =>
      mocks.sshExec
        ? mocks.sshExec(input)
        : { error: "no sshExec mock installed" },
    ssh_key_list: () => (mocks.sshKeyList ? mocks.sshKeyList() : { keys: [] }),
    list_models: () =>
      mocks.listModels
        ? mocks.listModels()
        : { error: "no listModels mock installed" },
    create_session: (input) =>
      mocks.createSession
        ? mocks.createSession(input)
        : { error: "no createSession mock installed" },
    dispatch_capture: (input) =>
      mocks.dispatchCapture
        ? mocks.dispatchCapture(input)
        : { error: "no dispatchCapture mock installed" },
    session_events: (input) =>
      mocks.sessionEvents
        ? mocks.sessionEvents(input)
        : { error: "no sessionEvents mock installed" },
    list_sessions_brief: () =>
      mocks.listSessionsBrief ? mocks.listSessionsBrief() : { sessions: [] },
    caller_scope: () =>
      mocks.callerScope
        ? mocks.callerScope()
        : {
            folder_id: null,
            project_id: null,
            session_id: null,
            authority: true,
          },
  };

  const table: Record<string, (raw: string) => string> = {};
  for (const name of HOST_FUNCTIONS) {
    table[name] = (raw: string) => {
      const input = JSON.parse(raw || "{}");
      hostCalls.push({ name, input });
      if (mocks.denied?.includes(name)) {
        throw `denied: ${name} is not granted to plugin 'app-manager'`;
      }
      return JSON.stringify(fns[name](input));
    };
  }
  setHostFunctionsForTesting(table);
  return store;
}

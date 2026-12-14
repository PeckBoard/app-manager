// The component port's host-facing paths, driven through the real `handle`
// export with fake host functions (test/hostShim.ts): the entry contract,
// a call the operator's grant DENIES, core's refusal of local programs while
// the caller's folder is the home directory (or there is no sandbox), and the
// local removal that now runs to completion inside its call.

import { describe, expect, it, vi } from "vitest";
import { installHost } from "./hostShim";
import { handle } from "../src/index";
import { explainLocalExecError, runOnTarget } from "../src/exec";
import { LOCAL_SANDBOX_NOTE, getJob } from "../src/jobs";
import { LOCAL_TARGET } from "../src/targets";
import { friendlyError } from "../src/view";

const OK_EXEC = {
  exit_code: 0,
  stdout: "",
  stderr: "",
  stdout_truncated: false,
  stderr_truncated: false,
  timed_out: false,
};

const UBUNTU = 'ID=ubuntu\nID_LIKE=debian\nVERSION_ID="24.04"\n';

// The exact text core returns (peckboard src/sandbox/plugin_exec.rs,
// check_writable_roots / confinement_for).
const REFUSED_HOME =
  "running programs is refused: the caller's folder '/home/ann' is your home directory, where a program could " +
  "change shell start-up files and autostart entries; use a project folder, or the operator can allow this " +
  "plugin to run programs unsandboxed";
const REFUSED_ROOT =
  "running programs is refused: the caller's folder '/' is the root of the filesystem, where a program could " +
  "change shell start-up files and autostart entries; use a project folder, or the operator can allow this " +
  "plugin to run programs unsandboxed";
const NO_SANDBOX =
  "running programs is refused: this system has no sandbox for plugin programs (macos without Landlock); the " +
  "operator can allow this plugin to run programs unsandboxed (full access)";

function tool(name: string, args: unknown = {}): any {
  return JSON.parse(
    handle("mcp.tool.invoke", JSON.stringify({ tool: name, arguments: args })),
  );
}

describe("handle (component entry)", () => {
  it("parses the payload string and returns the verdict as JSON", () => {
    installHost({});
    const v = tool("app_targets");
    expect(v.verdict).toBe("allow");
    expect(v.payload.targets[0].id).toBe("local");
  });

  it("serves the page on the public route and skips other hooks", () => {
    installHost({});
    const page = JSON.parse(
      handle(
        "http.request.before",
        JSON.stringify({ method: "GET", path: "/plugin-api/v1/app-manager" }),
      ),
    );
    expect(page.payload.status).toBe(200);
    expect(page.payload.body).toContain("<title>App Manager</title>");
    // No external loads: every script and style is inline.
    expect(page.payload.body).not.toMatch(/<script[^>]+src=|<link[^>]+href=/);
    expect(JSON.parse(handle("timer.tick", "{}"))).toEqual({ verdict: "skip" });
  });

  it("treats an unparsable payload as empty instead of throwing", () => {
    installHost({});
    expect(JSON.parse(handle("mcp.tool.invoke", "{nope")).verdict).toBe(
      "cancel",
    );
  });
});

describe("a narrower grant: denied host calls", () => {
  it("a denied store read surfaces the guard's error as the tool result", () => {
    installHost({}, { denied: ["store_list"] });
    const v = tool("app_targets");
    expect(v.verdict).toBe("allow");
    expect(v.payload.error).toMatch(/^denied: store_list is not granted/);
  });

  it("exec.any dropped: app_status reports the denial as the probe error, nothing runs", () => {
    installHost({}, { denied: ["exec_any"] });
    const v = tool("app_status", { app: "git", target: "local" });
    expect(v.payload.installed).toBe(false);
    expect(v.payload.probe_error).toMatch(/^denied: exec_any is not granted/);
  });

  it("ssh-keys dropped: the key picker route answers 400 with the denial", () => {
    installHost({}, { denied: ["ssh_key_list"] });
    const v = JSON.parse(
      handle(
        "http.request.authed",
        JSON.stringify({
          method: "GET",
          path: "/api/plugin-ui/app-manager/ssh-keys",
        }),
      ),
    );
    expect(v.payload.status).toBe(400);
    expect(JSON.parse(v.payload.body).error).toMatch(/^Denied: ssh_key_list/);
  });
});

describe("local programs refused by core", () => {
  it("explains the home-directory refusal: what happened and what to do", () => {
    const msg = explainLocalExecError(REFUSED_HOME);
    expect(msg).toMatch(
      /^App Manager could not run its check on the local host/,
    );
    expect(msg).toContain("home directory");
    expect(msg).toContain("Run this from a session in a project folder");
    expect(msg).toContain(
      "allow App Manager to run programs unsandboxed in Settings → Plugins → App Manager",
    );
    // Core's own words stay attached for the operator.
    expect(msg).toContain(REFUSED_HOME);
    expect(explainLocalExecError(REFUSED_ROOT)).toMatch(
      /^App Manager could not run/,
    );
  });

  it("explains a system without a sandbox", () => {
    const msg = explainLocalExecError(NO_SANDBOX);
    expect(msg).toContain("no sandbox for plugin programs");
    expect(msg).toContain("Settings → Plugins → App Manager");
  });

  it("leaves other errors alone", () => {
    expect(explainLocalExecError("denied: exec_any is not granted")).toBe(
      "denied: exec_any is not granted",
    );
  });

  it("runOnTarget throws the explanation when exec_any answers with the refusal", () => {
    installHost({}, { execAny: () => ({ error: REFUSED_HOME }) });
    expect(() => runOnTarget(LOCAL_TARGET, "command -v git")).toThrow(
      /Run this from a session in a project folder/,
    );
  });

  it("app_status and the page carry the explanation, unchanged by friendlyError", () => {
    installHost({}, { execAny: () => ({ error: REFUSED_HOME }) });
    const v = tool("app_status", { app: "git", target: "local" });
    expect(v.payload.probe_error).toMatch(/^App Manager could not run/);
    const page = JSON.parse(
      handle(
        "http.request.authed",
        JSON.stringify({
          method: "GET",
          path: "/api/plugin-ui/app-manager/apps",
          query: "target=local",
        }),
      ),
    );
    const body = JSON.parse(page.payload.body);
    expect(body.distro.supported).toBe(false);
    expect(body.distro.refusal).toMatch(/^App Manager could not run/);
    expect(friendlyError(explainLocalExecError(REFUSED_HOME))).toBe(
      explainLocalExecError(REFUSED_HOME),
    );
  });
});

describe("local removal runs inside its call", () => {
  it("runs the recipe once, keeps its output, and the next poll settles it without another run", () => {
    const scripts: string[] = [];
    installHost(
      {},
      {
        execAny: (input) => {
          const s = input.args[1];
          scripts.push(s);
          if (s.includes("/etc/os-release")) {
            return { ...OK_EXEC, stdout: UBUNTU };
          }
          if (s.startsWith("sudo -A apt-get remove")) {
            expect(input.timeout_secs).toBe(240);
            return {
              ...OK_EXEC,
              exit_code: 1,
              stderr:
                'sudo: The "no new privileges" flag is set, which prevents sudo from running as root.',
            };
          }
          // detect probe: still installed
          return { ...OK_EXEC, stdout: "/usr/bin/rg\n" };
        },
      },
    );
    const started = tool("app_remove", { app: "ripgrep", target: "local" });
    expect(started.payload.status).toBe("running");
    // No detached launch (nohup) and no /tmp logfile on the local host.
    expect(scripts.some((s) => s.includes("nohup"))).toBe(false);
    expect(
      scripts.filter((s) => s.startsWith("sudo -A apt-get remove")),
    ).toHaveLength(1);
    const job = getJob(started.payload.job_id)!;
    expect(job.result).toEqual({ exit_code: 1, ok: false });
    expect(job.log).toContain("no new privileges");
    expect(job.log).toContain(LOCAL_SANDBOX_NOTE);

    scripts.length = 0;
    const status = tool("app_status", { app: "ripgrep", target: "local" });
    expect(status.payload.job.status).toBe("failed");
    expect(status.payload.job.exit_code).toBe(1);
    expect(status.payload.job.log_tail).toContain(LOCAL_SANDBOX_NOTE);
    // The poll ran probes only, never the recipe or a pid/log check.
    expect(scripts.some((s) => s.startsWith("sudo"))).toBe(false);
    expect(scripts.some((s) => s.includes("kill -0"))).toBe(false);
  });

  it("a succeeded local removal drops the install record on the next poll", () => {
    const execAny = vi.fn((input: any) => {
      const s = input.args[1];
      if (s.includes("/etc/os-release")) return { ...OK_EXEC, stdout: UBUNTU };
      if (s.startsWith("sudo -A apt-get remove")) {
        return { ...OK_EXEC, stdout: "Removing ripgrep ...\n" };
      }
      return { ...OK_EXEC, exit_code: 1 }; // gone; dependency refresh fails quietly
    });
    const store = installHost(
      {
        installs: {
          "local:ripgrep": {
            job_id: "j0",
            target_id: "local",
            app_id: "ripgrep",
            installed_at: "2026-12-01T00:00:00Z",
            method: "apt",
            tracking: "tracked",
            primary: { name: "ripgrep", version: "14.1.0-1" },
            added: [],
            changed: [],
          },
        },
      },
      { execAny },
    );
    tool("app_remove", { app: "ripgrep", target: "local" });
    const status = tool("app_status", { app: "ripgrep", target: "local" });
    expect(status.payload.job.status).toBe("succeeded");
    expect(status.payload.job.log_tail).toContain("Removing ripgrep");
    expect(store.installs["local:ripgrep"]).toBeUndefined();
  });

  it("a refused folder fails the start with the explanation and marks the job failed", () => {
    const store = installHost({}, { execAny: () => ({ error: REFUSED_HOME }) });
    const v = tool("app_remove", { app: "ripgrep", target: "local" });
    expect(v.payload.error).toMatch(/App Manager could not run/);
    expect(store.jobs ?? {}).toEqual({});
  });
});

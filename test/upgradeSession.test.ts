// AI-session upgrades: the prompt holds the session to official sources and
// to "change nothing when already latest"; app_upgrade refuses remote
// targets and apps that aren't installed; the outcome is read from the
// version probe before vs after, never from the agent; and the row offers
// Upgrade only where it can run.

import { beforeEach, describe, expect, it } from "vitest";
import { Store, installHost } from "./hostShim";

import { findApp } from "../src/catalog";
import {
  buildUpgradePrompt,
  deriveUpgradeOutcome,
  pollSessionJob,
} from "../src/installSession";
import { JobRecord, getJob } from "../src/jobs";
import { dispatch } from "../src/lib";
import { LOCAL_TARGET, buildRecord, putTarget } from "../src/targets";
import { appRowView, jobView } from "../src/view";

const MODELS = [
  {
    id: "mock:plan-review",
    display_name: "Mock: plan review (thinking)",
    provider: "mock",
    account_id: null,
    thinking: true,
    tier: 3,
  },
];

function execResult(exit_code: number, stdout = "") {
  return {
    exit_code,
    stdout,
    stderr: "",
    stdout_truncated: false,
    stderr_truncated: false,
    timed_out: false,
  };
}

/** A local host where git is installed at `version` on Ubuntu. */
function hostExec(version: string) {
  return (input: { args: string[] }) => {
    const cmd = String(input.args[1]);
    if (cmd.includes("os-release")) return execResult(0, "ID=ubuntu\n");
    if (cmd === "command -v git") return execResult(0, "/usr/bin/git\n");
    if (cmd === "git --version") return execResult(0, `${version}\n`);
    return execResult(0);
  };
}

describe("upgrade prompt", () => {
  const git = findApp("git")!;

  it("holds the session to official sources and to changing nothing when already latest", () => {
    const p = buildUpgradePrompt(git, "apt", "git version 2.40.0");
    expect(p).toContain("git version 2.40.0");
    expect(p).toContain("OFFICIAL SOURCES ONLY");
    expect(p).toContain("Never a third-party mirror");
    expect(p).toContain("CHANGE NOTHING");
    expect(p).toContain("through apt");
    expect(p).toContain("sudo -A");
    expect(p).toContain("Do not run a system-wide upgrade");
    expect(p).toContain("`git --version`");
  });

  it("names pip and unknown channels plainly", () => {
    expect(buildUpgradePrompt(git, "pip", null)).toMatch(/installed with pip/);
    expect(buildUpgradePrompt(git, null, null)).toMatch(
      /no record of how it was installed/,
    );
    expect(buildUpgradePrompt(git, null, null)).toMatch(
      /version could not be read/,
    );
  });
});

describe("upgrade outcome", () => {
  const base = {
    appName: "Git",
    ended: true,
    sessionGone: false,
    probeInstalled: true,
  };

  it("succeeds with before → after when the version changed", () => {
    const o = deriveUpgradeOutcome({
      ...base,
      before: "git version 2.40.0",
      after: "git version 2.41.0",
    });
    expect(o.status).toBe("succeeded");
    expect(o.message).toBe(
      "Upgraded Git: git version 2.40.0 → git version 2.41.0.",
    );
  });

  it("says plainly when nothing was applied", () => {
    const o = deriveUpgradeOutcome({
      ...base,
      before: "git version 2.40.0",
      after: "git version 2.40.0",
    });
    expect(o.status).toBe("succeeded");
    expect(o.message).toMatch(/No newer version was applied/);
  });

  it("fails when the app is gone afterwards, or the session vanished", () => {
    expect(
      deriveUpgradeOutcome({ ...base, probeInstalled: false, before: "a", after: null })
        .status,
    ).toBe("failed");
    const gone = deriveUpgradeOutcome({
      ...base,
      ended: false,
      sessionGone: true,
      before: "a",
      after: null,
    });
    expect(gone.status).toBe("failed");
    expect(gone.message).toMatch(/ended before completing/);
  });
});

describe("app_upgrade", () => {
  let store: Store;
  let created: any[];
  let dispatched: any[];

  function call(args: any) {
    return JSON.parse(
      dispatch("mcp.tool.invoke", { tool: "app_upgrade", arguments: args }),
    ).payload;
  }

  beforeEach(() => {
    store = {};
    created = [];
    dispatched = [];
    installHost(store, {
      execAny: hostExec("git version 2.40.0"),
      listModels: () => ({ models: MODELS }),
      createSession: (input) => {
        created.push(input);
        return { session: { id: "sess-up" } };
      },
      dispatchCapture: (input) => {
        dispatched.push(input);
        return { ok: true };
      },
    });
  });

  it("starts an upgrade session that records the version it started from", () => {
    const res = call({ app: "git", target: "local", model: "mock:plan-review" });
    expect(res.action).toBe("upgrade");
    expect(res.session_id).toBe("sess-up");
    expect(created[0]).toMatchObject({ name: "Upgrade Git", is_temp: true });
    expect(dispatched[0].prompt).toContain("OFFICIAL SOURCES ONLY");
    expect(dispatched[0].prompt).toContain("through apt");
    const job = getJob(res.job_id)!;
    expect(job).toMatchObject({
      action: "upgrade",
      kind: "session",
      pm: null,
      version_before: "git version 2.40.0",
    });
  });

  it("refuses a remote target and an app that is not installed", () => {
    putTarget(
      buildRecord(
        { hostname: "box", username: "root", key_id: "vault-1" },
        null,
        () => "t1",
      ),
    );
    expect(call({ app: "git", target: "t1", model: "mock:plan-review" }).error).toMatch(
      /local Peckboard host/,
    );
    installHost(store, {
      execAny: (input) =>
        String(input.args[1]) === "command -v git" ? execResult(1) : execResult(0),
      listModels: () => ({ models: MODELS }),
    });
    expect(call({ app: "git", target: "local", model: "mock:plan-review" }).error).toMatch(
      /not installed/,
    );
    expect(created).toHaveLength(0);
  });
});

describe("polling an upgrade job", () => {
  function upgradeJob(): JobRecord {
    return {
      id: "u1",
      target_id: "local",
      app_id: "git",
      action: "upgrade",
      pid: 0,
      logfile: "/tmp/peckboard-lam-u1.log",
      status: "running",
      kind: "session",
      session_id: "sess-up",
      pm: null,
      last_seq: 0,
      version_before: "git version 2.40.0",
    };
  }

  function settle(versionAfter: string): JobRecord {
    installHost(
      {},
      {
        execAny: hostExec(versionAfter),
        sessionEvents: () => ({
          events: [{ seq: 1, kind: "agent-end", name: null }],
          latest_seq: 1,
        }),
        listSessionsBrief: () => ({ sessions: [{ session_id: "sess-up" }] }),
      },
    );
    return pollSessionJob(LOCAL_TARGET, upgradeJob()).job;
  }

  it("re-reads the version and reports the upgrade", () => {
    const job = settle("git version 2.41.0");
    expect(job.status).toBe("succeeded");
    expect(job.version_after).toBe("git version 2.41.0");
    expect(jobView(job, "").label).toBe("Upgraded via AI session");
  });

  it("an unchanged version is 'No upgrade applied', not an upgrade", () => {
    const job = settle("git version 2.40.0");
    expect(job.status).toBe("succeeded");
    expect(jobView(job, "").label).toBe("No upgrade applied");
    expect(job.message).toMatch(/still at git version 2.40.0/);
  });
});

describe("row: Upgrade is offered only where it can run", () => {
  const git = findApp("git")!;
  const installed = { installed: true, version: "git version 2.40.0" };

  it("local installed app is upgradable", () => {
    const row = appRowView(git, installed, "apt", null, null, "local");
    expect(row.upgradable).toBe(true);
    expect(row.upgrade_blocked_reason).toBeNull();
  });

  it("remote installed app is not, and says why", () => {
    const row = appRowView(git, installed, "apt", null, null, "remote");
    expect(row.upgradable).toBe(false);
    expect(row.upgrade_blocked_reason).toMatch(/local Peckboard host/);
  });

  it("an app that isn't installed has nothing to upgrade", () => {
    const row = appRowView(git, { installed: false, version: null }, "apt", null, null, "local");
    expect(row.upgradable).toBe(false);
    expect(row.upgrade_blocked_reason).toBeNull();
  });
});

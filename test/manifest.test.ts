// manifest.json is what `peck-plugin pack` embeds and core validates, and
// nothing in src/ imports it — so a typo here only shows up as a plugin that
// refuses to load or a call that is denied at run time. These tests are the
// guard: every route the page calls and every tool the code serves is
// declared, and every host function the code calls has its capability.

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import manifest from "../manifest.json";
import pkg from "../package.json";
import { HOST_FUNCTIONS } from "./hostShim";

const API = "/api/plugin-ui/app-manager";
const SRC = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "src",
);

function srcFiles(): { file: string; text: string }[] {
  return readdirSync(SRC)
    .filter((f) => f.endsWith(".ts"))
    .map((f) => ({ file: f, text: readFileSync(path.join(SRC, f), "utf8") }));
}

describe("manifest.json", () => {
  const authed = manifest.routes.authed.map((r) => `${r.method} ${r.path}`);

  it("declares every ui route the dashboard calls, including manual-app CRUD", () => {
    for (const route of [
      `GET ${API}/apps`,
      `GET ${API}/apps-custom`,
      `POST ${API}/apps-custom`,
      `POST ${API}/apps-custom-remove`,
      `POST ${API}/apps-custom-research`,
      `POST ${API}/apps-custom-suggestion`,
      `POST ${API}/remove`,
    ]) {
      expect(authed).toContain(route);
    }
  });

  it("declares every authed route http.ts serves, and nothing else", () => {
    const http = readFileSync(path.join(SRC, "http.ts"), "utf8");
    const served = [
      ...http.matchAll(
        /method === "(GET|POST)" && path === `\$\{API\}(\/[a-z-]+)`/g,
      ),
    ].map((m) => `${m[1]} ${API}${m[2]}`);
    expect([...served].sort()).toEqual([...authed].sort());
    expect(manifest.routes.public).toEqual([
      { method: "GET", path: "/plugin-api/v1/app-manager" },
    ]);
  });

  it("names its tools as lib.ts dispatches them", () => {
    const names = manifest.mcp_tools.map((t) => t.name);
    expect(names).toEqual([
      "app_targets",
      "app_list",
      "app_status",
      "app_install",
      "app_upgrade",
      "app_remove",
      "app_deps",
      "app_record_details",
    ]);
    const lib = readFileSync(path.join(SRC, "lib.ts"), "utf8");
    const dispatched = [...lib.matchAll(/^\s+(app_[a-z_]+): /gm)].map(
      (m) => m[1],
    );
    expect([...dispatched].sort()).toEqual([...names].sort());
    // The detail-filling tool must say what it will not do: an agent's
    // command is a suggestion, not something the plugin arms.
    const details = manifest.mcp_tools.find(
      (t) => t.name === "app_record_details",
    )!;
    expect(details.description).toContain("SUGGESTION");
    expect(details.input_schema.required).toEqual(["app"]);
  });

  it("says plainly that a manually added app's command is user-authored", () => {
    expect(manifest.description).toContain("ADDED BY HAND");
    expect(manifest.description).toContain("official sources");
    expect(manifest.description).toContain("user-authored shell");
  });

  it("has the sidebar item pointing at the page", () => {
    expect(manifest.ui.items).toEqual([
      expect.objectContaining({
        kind: "sidebar",
        id: "app-manager",
        label: "App Manager",
        path: "/plugin-api/v1/app-manager",
      }),
    ]);
  });
});

// The registry compares its version against what the LOADED component's
// manifest reports. If the manifest lags package.json, every upgrade
// "succeeds" but the upgrade-available chip never clears.
describe("manifest version source", () => {
  it("matches package.json exactly", () => {
    expect(manifest.id).toBe("app-manager");
    expect(manifest.version).toBe(pkg.version);
  });
});

// A host call whose capability the manifest does not request is not even
// imported by the component: it fails at run time with "not available".
const CAPABILITY_OF: Record<string, string | null> = {
  store_get: "store",
  store_put: "store",
  store_list: "store",
  store_delete: "store",
  exec_any: "exec.any",
  ssh_exec: "ssh",
  ssh_key_list: "ssh-keys",
  list_models: "models",
  create_session: "sessions-write",
  dispatch_capture: "sessions-write",
  session_events: "sessions-read",
  list_sessions_brief: "sessions-read",
  caller_scope: null, // always allowed
};

describe("capabilities", () => {
  it("requests the capability of every host function the plugin calls", () => {
    const called = new Set<string>();
    for (const { text } of srcFiles()) {
      for (const m of text.matchAll(
        /hostCall\(\s*"(?:peckboard_)?([A-Za-z0-9_]+)"/g,
      )) {
        called.add(m[1]);
      }
    }
    expect([...called].sort()).toEqual([...HOST_FUNCTIONS].sort());
    for (const fn of called) {
      expect(fn in CAPABILITY_OF, `unmapped host function ${fn}`).toBe(true);
      const cap = CAPABILITY_OF[fn];
      if (cap !== null) expect(manifest.capabilities).toContain(cap);
    }
  });

  it("asks for no network for its programs and reaches any registered SSH host", () => {
    // Local programs are probes and removals; installers that download run
    // in the AI session or over SSH, never as a plugin program.
    expect(manifest.capabilities).not.toContain("exec-network");
    expect(manifest.capabilities).not.toContain("exec");
    expect(manifest.ssh.hosts).toEqual(["*"]);
    // Read-only package databases and install dirs: never a write grant.
    for (const p of manifest.paths) expect(p.mode).toBe("read");
  });

  it("has the real HOME without reading the whole home directory", () => {
    // exec-real-home sets HOME; only the install locations the probes need
    // are readable, never the home directory itself or its credential
    // stores (~/.ssh, ~/.aws, ~/.config).
    expect(manifest.capabilities).toContain("exec-real-home");
    expect(manifest.capabilities).not.toContain("exec-home-read");
    const home = manifest.paths
      .map((p) => p.prefix)
      .filter((p) => p.startsWith("~"));
    expect(home).toEqual([
      "~/.local/bin",
      "~/.local/lib",
      "~/.local/share/claude",
      "~/.local/share/cursor-agent",
      "~/.local/share/orca-slicer",
      "~/.local/share/flatpak",
      "~/.nvm",
      "~/.npm-global",
    ]);
  });

  it("keeps the old call timeout as the deadline and one instance", () => {
    expect(manifest.deadline_secs).toBe(300);
    expect(manifest.concurrency).toBe(1);
  });

  it("exports only a synchronous handle and calls no host at module top level", () => {
    for (const { file, text } of srcFiles()) {
      expect(text, file).not.toMatch(/\basync\s+function\b|\bawait\b/);
      expect(text, file).not.toMatch(/Host\.|Memory\./);
    }
  });
});

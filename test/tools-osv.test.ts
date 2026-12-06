import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig } from "../src/config.ts";
import type { DiffFile } from "../src/git.ts";
import { isOsvTarget, osvFindings, runTools } from "../src/tools.ts";

const roots: string[] = [];
const posix = process.platform !== "win32";

function scratch(): string {
  const root = mkdtempSync(join(tmpdir(), "shadow-osv-"));
  roots.push(root);
  return root;
}

function write(root: string, path: string, content: string): string {
  const absolute = join(root, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content);
  return absolute;
}

function configFor(root: string) {
  return loadConfig({ cwd: root, home: join(root, "home") }).config;
}

function diffFile(path: string, content: string, ranges: DiffFile["ranges"]): DiffFile {
  return {
    path,
    status: "modified",
    additions: ranges.reduce((total, range) => total + range.end - range.start + 1, 0),
    deletions: 0,
    content,
    ranges,
    truncated: false,
    keptLines: content.split("\n").length,
    totalLines: content.split("\n").length,
  };
}

const lockfile = `{
  "name": "probe",
  "lockfileVersion": 3,
  "packages": {
    "node_modules/lodash": {
      "version": "4.17.20"
    }
  }
}
`;

const osvJson = JSON.stringify({
  results: [
    {
      source: { path: "package-lock.json", type: "lockfile" },
      packages: [
        {
          package: { name: "lodash", version: "4.17.20", ecosystem: "npm" },
          vulnerabilities: [
            {
              id: "GHSA-35jh-r3h4-6jhm",
              aliases: ["CVE-2021-23337"],
              summary: "Command injection in lodash",
              database_specific: { severity: "HIGH" },
              affected: [{ ranges: [{ type: "SEMVER", events: [{ introduced: "4.0.0" }, { fixed: "4.17.21" }] }] }],
            },
          ],
          groups: [{ ids: ["GHSA-35jh-r3h4-6jhm"], aliases: ["CVE-2021-23337"] }],
        },
      ],
    },
  ],
});

function fakeOsv(root: string, scanBody: string): string {
  const script = write(
    root,
    "bin/osv-scanner",
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "osv-scanner version: 2.7.1"; exit 0; fi\n${scanBody}\n`,
  );
  chmodSync(script, 0o755);
  return script;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("isOsvTarget", () => {
  test("recognises lockfiles and manifests, rejects source files", () => {
    expect(isOsvTarget("package-lock.json")).toBe(true);
    expect(isOsvTarget("web/pnpm-lock.yaml")).toBe(true);
    expect(isOsvTarget("requirements.txt")).toBe(true);
    expect(isOsvTarget("Cargo.lock")).toBe(true);
    expect(isOsvTarget("src/index.ts")).toBe(false);
    expect(isOsvTarget("README.md")).toBe(false);
  });
});

describe("osvFindings", () => {
  test("maps a vulnerable package to the changed version line", () => {
    const root = scratch();
    const file = diffFile("package-lock.json", lockfile, [{ start: 6, end: 6 }]);
    const findings = osvFindings(root, [file], JSON.parse(osvJson));

    expect(findings).toHaveLength(1);
    expect(findings[0]?.rule).toBe("osv/GHSA-35jh-r3h4-6jhm");
    expect(findings[0]?.path).toBe("package-lock.json");
    expect(findings[0]?.line).toBe(6);
    expect(findings[0]?.severity).toBe("major");
    expect(findings[0]?.category).toBe("security");
    expect(findings[0]?.evidence).toBe("osv-scanner GHSA-35jh-r3h4-6jhm");
    expect(findings[0]?.body).toContain("Upgrade past 4.17.21");
    expect(findings[0]?.body).toContain("CVE-2021-23337");
  });

  test("one advisory group is one finding even with aliases", () => {
    const root = scratch();
    const file = diffFile("package-lock.json", lockfile, [{ start: 6, end: 6 }]);
    const parsed = JSON.parse(osvJson);
    parsed.results[0].packages[0].groups[0].ids.push("CVE-2021-23337");
    const findings = osvFindings(root, [file], parsed);
    expect(findings).toHaveLength(1);
  });

  test("a vulnerable package absent from the file is not anchored", () => {
    const root = scratch();
    const file = diffFile("package-lock.json", lockfile, [{ start: 6, end: 6 }]);
    const parsed = JSON.parse(osvJson);
    parsed.results[0].packages[0].package.name = "left-pad";
    expect(osvFindings(root, [file], parsed)).toEqual([]);
  });

  test("malformed scanner output yields no findings", () => {
    const root = scratch();
    expect(osvFindings(root, [], undefined)).toEqual([]);
    expect(osvFindings(root, [], { results: "nope" })).toEqual([]);
  });

  test("a package outside the changed hunks is not anchored", () => {
    const root = scratch();
    // The name/version sit on lines 5-6; only the header lines changed.
    const file = diffFile("package-lock.json", lockfile, [{ start: 1, end: 2 }]);
    expect(osvFindings(root, [file], JSON.parse(osvJson))).toEqual([]);
  });
});

describe("runOsv", () => {
  const scripted = posix ? test : test.skip;

  test("a missing binary is a clean skip with a note", () => {
    const root = scratch();
    write(root, "package-lock.json", lockfile);
    const result = runTools({
      cwd: root,
      files: [diffFile("package-lock.json", lockfile, [{ start: 6, end: 6 }])],
      config: configFor(root),
      paths: { osv: join(root, "missing-osv-scanner") },
    });

    const outcome = result.outcomes.find((item) => item.name === "osv");
    expect(outcome?.status).toBe("skipped");
    expect(outcome?.detail).toBe("not installed (pinned 2.7.1)");
    expect(result.notes.some((note) => note.startsWith("osv: skipped"))).toBe(true);
  });

  test("no changed manifest skips before looking for the binary", () => {
    const root = scratch();
    write(root, "src/app.ts", "export const a = 1;\n");
    const result = runTools({
      cwd: root,
      files: [diffFile("src/app.ts", "export const a = 1;\n", [{ start: 1, end: 1 }])],
      config: configFor(root),
    });

    expect(result.outcomes.find((item) => item.name === "osv")?.detail).toBe(
      "no manifests or lockfiles changed",
    );
  });

  scripted("scanner findings become anchored findings", () => {
    const root = scratch();
    write(root, "package-lock.json", lockfile);
    const osv = fakeOsv(root, `cat <<'JSON'\n${osvJson}\nJSON\nexit 1`);

    const result = runTools({
      cwd: root,
      files: [diffFile("package-lock.json", lockfile, [{ start: 6, end: 6 }])],
      config: configFor(root),
      paths: { osv },
    });

    const finding = result.findings.find((item) => item.rule.startsWith("osv/"));
    expect(finding?.path).toBe("package-lock.json");
    expect(finding?.line).toBe(6);
    expect(result.outcomes.find((item) => item.name === "osv")).toMatchObject({
      status: "ok",
      detail: "1 finding(s)",
      findings: 1,
    });
  });

  scripted("a finding outside the changed hunks is dropped", () => {
    const root = scratch();
    write(root, "package-lock.json", lockfile);
    const osv = fakeOsv(root, `cat <<'JSON'\n${osvJson}\nJSON\nexit 1`);

    const result = runTools({
      cwd: root,
      files: [diffFile("package-lock.json", lockfile, [{ start: 1, end: 2 }])],
      config: configFor(root),
      paths: { osv },
    });

    expect(result.findings.some((item) => item.rule.startsWith("osv/"))).toBe(false);
    expect(result.outcomes.find((item) => item.name === "osv")).toMatchObject({
      status: "ok",
      detail: "0 finding(s)",
    });
  });

  scripted("a clean scan stays clean", () => {
    const root = scratch();
    write(root, "package-lock.json", lockfile);
    const osv = fakeOsv(root, `echo '{"results":[]}'\nexit 0`);

    const result = runTools({
      cwd: root,
      files: [diffFile("package-lock.json", lockfile, [{ start: 1, end: 8 }])],
      config: configFor(root),
      paths: { osv },
    });

    expect(result.findings.some((item) => item.rule.startsWith("osv/"))).toBe(false);
    expect(result.outcomes.find((item) => item.name === "osv")?.status).toBe("ok");
  });

  scripted("a database host on stdout does not downgrade a clean scan", () => {
    const root = scratch();
    write(root, "package-lock.json", lockfile);
    const osv = fakeOsv(
      root,
      `echo '{"results":[],"experimental_config":{"database":"https://api.osv.dev"}}'\nexit 0`,
    );

    const result = runTools({
      cwd: root,
      files: [diffFile("package-lock.json", lockfile, [{ start: 6, end: 6 }])],
      config: configFor(root),
      paths: { osv },
    });

    expect(result.outcomes.find((item) => item.name === "osv")).toMatchObject({
      status: "ok",
      detail: "0 finding(s)",
    });
  });

  scripted("a partial offline scan keeps its findings and says so", () => {
    const root = scratch();
    write(root, "package-lock.json", lockfile);
    const osv = fakeOsv(
      root,
      `cat <<'JSON'\n${osvJson}\nJSON\necho "max retries exceeded: dial tcp: lookup api.osv.dev: no such host" >&2\nexit 127`,
    );

    const result = runTools({
      cwd: root,
      files: [diffFile("package-lock.json", lockfile, [{ start: 6, end: 6 }])],
      config: configFor(root),
      paths: { osv },
    });

    const outcome = result.outcomes.find((item) => item.name === "osv");
    expect(outcome?.status).toBe("ok");
    expect(outcome?.detail).toBe("1 finding(s) (database partially unavailable)");
    expect(result.findings.filter((item) => item.rule.startsWith("osv/"))).toHaveLength(1);
  });

  scripted("an offline run is a clean skip, not a failure", () => {
    const root = scratch();
    write(root, "package-lock.json", lockfile);
    // osv-scanner exits 127 but still prints valid empty JSON when the API is
    // unreachable; the stderr marker must win so a failed scan never looks clean.
    const osv = fakeOsv(
      root,
      `echo '{"results":[]}'\necho "max retries exceeded: dial tcp: lookup api.osv.dev: no such host" >&2\nexit 127`,
    );

    const result = runTools({
      cwd: root,
      files: [diffFile("package-lock.json", lockfile, [{ start: 6, end: 6 }])],
      config: configFor(root),
      paths: { osv },
    });

    const outcome = result.outcomes.find((item) => item.name === "osv");
    expect(outcome?.status).toBe("skipped");
    expect(outcome?.detail).toContain("vulnerability database unavailable");
    expect(outcome?.detail).toContain("api.osv.dev");
  });

  scripted("a version mismatch skips instead of running", () => {
    const root = scratch();
    write(root, "package-lock.json", lockfile);
    const osv = write(
      root,
      "bin/osv-scanner",
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "osv-scanner version: 2.6.0"; exit 0; fi\necho nope >&2\nexit 127\n',
    );
    chmodSync(osv, 0o755);

    const result = runTools({
      cwd: root,
      files: [diffFile("package-lock.json", lockfile, [{ start: 6, end: 6 }])],
      config: configFor(root),
      paths: { osv },
    });

    expect(result.outcomes.find((item) => item.name === "osv")?.detail).toBe(
      "version mismatch (pinned 2.7.1; found 2.6.0)",
    );
  });

  test("an explicitly disabled tool reports disabled", () => {
    const root = scratch();
    write(root, "package-lock.json", lockfile);
    const config = configFor(root);
    config.tools.osv = "off";

    const result = runTools({
      cwd: root,
      files: [diffFile("package-lock.json", lockfile, [{ start: 6, end: 6 }])],
      config,
    });

    expect(result.outcomes.find((item) => item.name === "osv")?.detail).toBe(
      "disabled by tools.osv",
    );
  });
});

import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  fetchErrorText,
  isBrokenEndpoint,
  probeEnvironmentWith,
  probeUrl,
  readToolchainMajor,
  type FetchLike,
  type ProbeEnvironmentDeps,
} from "../src/start/preflight";

const roots: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "swarmx-probes-"));
  roots.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});

function probeDeps(overrides: Partial<ProbeEnvironmentDeps> = {}): ProbeEnvironmentDeps {
  return {
    runJavaVersion: () => null,
    readToolchainMajor: () => null,
    fetchImpl: async () => ({ ok: true, status: 200 }),
    env: {},
    ...overrides,
  };
}

describe("probeEnvironmentWith", () => {
  test("passes the root to runJavaVersion and marks JDK 25 as toolchain-ready", async () => {
    const seenRoots: string[] = [];
    const snapshot = await probeEnvironmentWith(
      probeDeps({
        runJavaVersion: (root) => {
          seenRoots.push(root);
          return 'openjdk version "25" 2025-09-16';
        },
      }),
      "/tmp/project",
    );
    expect(seenRoots).toEqual(["/tmp/project"]);
    expect(snapshot.javaVersion).toBe('openjdk version "25" 2025-09-16');
    expect(snapshot.mavenToolchain).toBe(true);
  });

  test("JDK 21 without a 25 toolchain is not toolchain-ready", async () => {
    const snapshot = await probeEnvironmentWith(
      probeDeps({
        runJavaVersion: () => 'openjdk version "21.0.2"',
        readToolchainMajor: () => null,
      }),
      "/tmp/project",
    );
    expect(snapshot.mavenToolchain).toBe(false);
  });

  test("an absent JDK with a 25 toolchain stays toolchain-ready", async () => {
    const snapshot = await probeEnvironmentWith(
      probeDeps({
        runJavaVersion: () => null,
        readToolchainMajor: () => 25,
      }),
      "/tmp/project",
    );
    expect(snapshot.javaVersion).toBeNull();
    expect(snapshot.mavenToolchain).toBe(true);
  });

  test("an absent JDK and a 21 toolchain is not toolchain-ready", async () => {
    const snapshot = await probeEnvironmentWith(
      probeDeps({ readToolchainMajor: () => 21 }),
      "/tmp/project",
    );
    expect(snapshot.mavenToolchain).toBe(false);
  });

  test("no environment variables configured leaves only java fields", async () => {
    const snapshot = await probeEnvironmentWith(probeDeps(), "/tmp/project");
    expect(snapshot).toEqual({ javaVersion: null, mavenToolchain: false });
    expect("artifactory" in snapshot).toBe(false);
    expect("mcp" in snapshot).toBe(false);
    expect("endpoints" in snapshot).toBe(false);
  });

  test("Artifactory 200 succeeds without sending a token header", async () => {
    const requests: { url: string; headers: unknown }[] = [];
    const snapshot = await probeEnvironmentWith(
      probeDeps({
        env: { ARTIFACTORY_URL: "https://artifactory.example/api/system/ping" },
        fetchImpl: async (url, init) => {
          requests.push({ url, headers: init?.headers });
          return { ok: true, status: 200, statusText: "OK" };
        },
      }),
      "/tmp/project",
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe("https://artifactory.example/api/system/ping");
    expect(requests[0]?.headers).toEqual({});
    expect(snapshot.artifactory).toEqual({ ok: true, status: 200, detail: undefined });
  });

  test("Artifactory 401 sends the token header and records the status", async () => {
    const requests: { url: string; headers: unknown; method?: string }[] = [];
    const snapshot = await probeEnvironmentWith(
      probeDeps({
        env: {
          ARTIFACTORY_URL: "https://artifactory.example/api/system/ping",
          ARTIFACTORY_TOKEN: "s3cr3t",
        },
        fetchImpl: async (url, init) => {
          requests.push({ url, headers: init?.headers, method: init?.method });
          return { ok: false, status: 401, statusText: "Unauthorized" };
        },
      }),
      "/tmp/project",
    );
    expect(requests[0]?.method).toBe("GET");
    expect(requests[0]?.headers).toEqual({ "X-JFrog-Art-Api": "s3cr3t" });
    expect(snapshot.artifactory).toEqual({ ok: false, status: 401, detail: "Unauthorized" });
  });

  test("Artifactory network failure reports the cause code", async () => {
    const error = Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } });
    const snapshot = await probeEnvironmentWith(
      probeDeps({
        env: { ARTIFACTORY_URL: "https://artifactory.example/api/system/ping" },
        fetchImpl: async () => {
          throw error;
        },
      }),
      "/tmp/project",
    );
    expect(snapshot.artifactory).toEqual({ ok: false, detail: "ENOTFOUND" });
  });

  test("SonarQube reachable yields a healthy MCP entry", async () => {
    const urls: string[] = [];
    const snapshot = await probeEnvironmentWith(
      probeDeps({
        env: { SONAR_HOST_URL: "https://sonar.example/" },
        fetchImpl: async (url) => {
          urls.push(url);
          return { ok: true, status: 200 };
        },
      }),
      "/tmp/project",
    );
    expect(urls).toEqual(["https://sonar.example/api/system/status"]);
    expect(snapshot.mcp).toEqual([{ name: "sonarqube", ok: true }]);
  });

  test("SonarQube down yields an unhealthy MCP entry with the error", async () => {
    const snapshot = await probeEnvironmentWith(
      probeDeps({
        env: { SONAR_HOST_URL: "https://sonar.example" },
        fetchImpl: async () => {
          throw new Error("connection refused");
        },
      }),
      "/tmp/project",
    );
    expect(snapshot.mcp).toEqual([
      { name: "sonarqube", ok: false, detail: "connection refused" },
    ]);
  });

  test("external endpoints probe each configured URL and keep per-endpoint state", async () => {
    const error = Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } });
    const snapshot = await probeEnvironmentWith(
      probeDeps({
        env: {
          DATADOG_API_URL: "https://dd.example",
          WEBFETCH_URL: "https://wf.example",
        },
        fetchImpl: async (url) => {
          if (url === "https://dd.example") return { ok: false, status: 404 };
          throw error;
        },
      }),
      "/tmp/project",
    );
    expect(snapshot.endpoints).toEqual([
      { name: "datadog", url: "https://dd.example", ok: false, status: 404 },
      { name: "webfetch", url: "https://wf.example", ok: false, error: "ENOTFOUND" },
    ]);
  });

  test("only configured external endpoints are probed", async () => {
    const urls: string[] = [];
    const snapshot = await probeEnvironmentWith(
      probeDeps({
        env: { DATADOG_API_URL: "https://dd.example", WEBFETCH_URL: "   " },
        fetchImpl: async (url) => {
          urls.push(url);
          return { ok: true, status: 200 };
        },
      }),
      "/tmp/project",
    );
    expect(urls).toEqual(["https://dd.example"]);
    expect(snapshot.endpoints).toEqual([
      { name: "datadog", url: "https://dd.example", ok: true, status: 200 },
    ]);
  });
});

describe("readToolchainMajor", () => {
  test("reads the major version from a temporary toolchains.xml", async () => {
    const dir = await tempDir();
    const jdk25 = join(dir, "toolchains-25.xml");
    await writeFile(
      jdk25,
      '<toolchains><toolchain><provides><version>25</version></provides></toolchain></toolchains>',
      "utf8",
    );
    expect(readToolchainMajor([jdk25])).toBe(25);

    const jdk21 = join(dir, "toolchains-21.xml");
    await writeFile(jdk21, "<version> 21 </version>", "utf8");
    expect(readToolchainMajor([jdk21])).toBe(21);
  });

  test("returns null for unreadable or missing candidates and files without a version", async () => {
    const dir = await tempDir();
    const unreadable = join(dir, "as-directory");
    await mkdir(unreadable);
    expect(readToolchainMajor([unreadable])).toBeNull();

    const missing = join(dir, "missing.xml");
    expect(readToolchainMajor([missing])).toBeNull();

    const noVersion = join(dir, "no-version.xml");
    await writeFile(noVersion, "<toolchains/>", "utf8");
    expect(readToolchainMajor([noVersion])).toBeNull();
  });

  test("skips unreadable candidates and returns the next match", async () => {
    const dir = await tempDir();
    const unreadable = join(dir, "as-directory");
    await mkdir(unreadable);
    const good = join(dir, "toolchains.xml");
    await writeFile(good, "<version>25</version>", "utf8");
    expect(readToolchainMajor([unreadable, good])).toBe(25);
  });
});

describe("fetchErrorText", () => {
  test("prefers cause.code over the error message", () => {
    const error = Object.assign(new Error("fetch failed"), { cause: { code: "EAI_AGAIN" } });
    expect(fetchErrorText(error)).toBe("EAI_AGAIN");
  });

  test("falls back to the message when the cause has no code", () => {
    expect(fetchErrorText(new Error("boom"))).toBe("boom");
  });

  test("stringifies non-Error values", () => {
    expect(fetchErrorText("ENOTFOUND")).toBe("ENOTFOUND");
    expect(fetchErrorText(42)).toBe("42");
  });
});

describe("probeUrl", () => {
  test("200 returns ok and the status", async () => {
    const fetchImpl: FetchLike = async () => ({ ok: true, status: 200 });
    expect(await probeUrl("https://ok.example", fetchImpl)).toEqual({ ok: true, status: 200 });
  });

  test("404 returns not-ok with the status", async () => {
    const fetchImpl: FetchLike = async () => ({ ok: false, status: 404 });
    expect(await probeUrl("https://missing.example", fetchImpl)).toEqual({
      ok: false,
      status: 404,
    });
  });

  test("a thrown error becomes not-ok with the error text", async () => {
    const fetchImpl: FetchLike = async () => {
      throw Object.assign(new Error("fetch failed"), { cause: { code: "ETIMEDOUT" } });
    };
    expect(await probeUrl("https://slow.example", fetchImpl)).toEqual({
      ok: false,
      error: "ETIMEDOUT",
    });
  });
});

describe("isBrokenEndpoint", () => {
  test("treats explicit failure, 404/410, network errors and empty observations as broken", () => {
    expect(isBrokenEndpoint({ name: "a", ok: false, status: 200 })).toBe(true);
    expect(isBrokenEndpoint({ name: "b", ok: true, status: 404 })).toBe(true);
    expect(isBrokenEndpoint({ name: "c", status: 410 })).toBe(true);
    expect(isBrokenEndpoint({ name: "d", error: "ENOTFOUND" })).toBe(true);
    expect(isBrokenEndpoint({ name: "e", error: "getaddrinfo EAI_AGAIN" })).toBe(true);
    expect(isBrokenEndpoint({ name: "f", error: "ETIMEDOUT" })).toBe(true);
    expect(isBrokenEndpoint({ name: "g", error: "connect ECONNREFUSED" })).toBe(true);
    expect(isBrokenEndpoint({ name: "h", error: "fetch failed" })).toBe(true);
    expect(isBrokenEndpoint({ name: "i", error: "network down" })).toBe(true);
    expect(isBrokenEndpoint({ name: "j" })).toBe(true);
  });

  test("treats healthy observations as not broken", () => {
    expect(isBrokenEndpoint({ name: "ok", ok: true, status: 200 })).toBe(false);
    expect(isBrokenEndpoint({ name: "redirect", status: 302 })).toBe(false);
    expect(isBrokenEndpoint({ name: "app-error", ok: true, status: 500 })).toBe(false);
    expect(isBrokenEndpoint({ name: "warn", ok: true, status: 302, error: "slow" })).toBe(false);
  });
});

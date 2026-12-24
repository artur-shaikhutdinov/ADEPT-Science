import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { digest, ServiceError, type KeychainBackendKind } from "../../contracts/src/index.ts";

const ENV_REF_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** The message never repeats the input: it may be a secret that was entered in place of the name. */
export function validateEnvRef(envRef: unknown): string {
  if (typeof envRef !== "string" || !ENV_REF_RE.test(envRef)) {
    throw new ServiceError(
      "INVALID_REQUEST",
      "envRef must be the name of an environment variable: 1-128 letters, digits and underscores, not starting with a digit",
    );
  }
  return envRef;
}

export type KeychainProbeInfo = {
  available: boolean;
  backend: KeychainBackendKind;
  reason?: string;
};

export interface KeychainBackend {
  probe(): KeychainProbeInfo;
  set(envRef: string, secret: string): void;
  get(envRef: string): string | null;
  delete(envRef: string): boolean;
  listRefs(): string[];
}

/**
 * Explicit test-only in-memory keychain backend (injected via HostServerOptions.keychain in tests;
 * NEVER used as a production fallback).
 */
export class InMemoryKeychainBackend implements KeychainBackend {
  private readonly store = new Map<string, string>();
  private available: boolean;
  private reason?: string;

  constructor(opts: { available?: boolean; reason?: string } = {}) {
    this.available = opts.available ?? true;
    this.reason = opts.reason;
  }

  setAvailable(available: boolean, reason?: string) {
    this.available = available;
    this.reason = reason;
  }

  probe(): KeychainProbeInfo {
    if (!this.available) {
      return { available: false, backend: "none", reason: this.reason || "Keychain unavailable" };
    }
    return { available: true, backend: "memory-test" };
  }

  set(envRef: string, secret: string): void {
    validateEnvRef(envRef);
    if (!this.available) {
      throw new ServiceError("KEYCHAIN_UNAVAILABLE", this.reason || "OS Keychain is unavailable");
    }
    if (typeof secret !== "string" || secret.length === 0) {
      throw new ServiceError("INVALID_REQUEST", "Secret value must be non-empty");
    }
    this.store.set(envRef, secret);
  }

  get(envRef: string): string | null {
    validateEnvRef(envRef);
    if (!this.available) return null;
    return this.store.get(envRef) ?? null;
  }

  delete(envRef: string): boolean {
    validateEnvRef(envRef);
    if (!this.available) {
      throw new ServiceError("KEYCHAIN_UNAVAILABLE", this.reason || "OS Keychain is unavailable");
    }
    return this.store.delete(envRef);
  }

  listRefs(): string[] {
    if (!this.available) return [];
    return [...this.store.keys()].sort();
  }
}

function findWinKeychainHelper(): string | null {
  const fromEnv = process.env.ADEPT_WIN_KEYCHAIN;
  if (fromEnv && fs.existsSync(fromEnv)) return path.resolve(fromEnv);

  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "adept-win-keychain.exe"),
    path.resolve(here, "../dist/adept-win-keychain.exe"),
    path.resolve(process.cwd(), "dist/adept-win-keychain.exe"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }

  const csCandidates = [
    path.resolve(here, "../packages/harness/native/win-keychain-cs/AdeptWinKeychain.cs"),
    path.resolve(here, "../native/win-keychain-cs/AdeptWinKeychain.cs"),
    path.resolve(process.cwd(), "packages/harness/native/win-keychain-cs/AdeptWinKeychain.cs"),
  ];
  const csSource = csCandidates.find(c => fs.existsSync(c));
  const csc = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe",
  );
  if (!csSource || !fs.existsSync(csc)) return null;

  const hash = digest(fs.readFileSync(csSource)).slice(0, 16);
  const cacheDir = path.join(os.tmpdir(), "adept-win-keychain-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const compiled = path.join(cacheDir, `adept-win-keychain-${hash}.exe`);
  if (fs.existsSync(compiled)) return compiled;

  const tmpOut = `${compiled}.${process.pid}.tmp.exe`;
  const res = spawnSync(csc, ["/nologo", "/optimize+", "/platform:x64", `/out:${tmpOut}`, csSource], {
    encoding: "utf8",
    windowsHide: true,
    timeout: 30_000,
  });
  if (res.status === 0 && fs.existsSync(tmpOut)) {
    try {
      fs.renameSync(tmpOut, compiled);
    } catch {
      if (fs.existsSync(tmpOut)) fs.rmSync(tmpOut, { force: true });
    }
    if (fs.existsSync(compiled)) return compiled;
  } else if (fs.existsSync(tmpOut)) {
    fs.rmSync(tmpOut, { force: true });
  }
  return null;
}

/**
 * Native 3-OS Keychain store (Windows Credential Manager, macOS Keychain, Linux Secret Service).
 * Zero plaintext fallback: throws ServiceError("KEYCHAIN_UNAVAILABLE") when unavailable/locked.
 * Only non-secret envRef index names are cached on macOS/Linux (never secret values!).
 */
export class OsKeychainStore implements KeychainBackend {
  readonly servicePrefix: string;
  private readonly hostDir: string;
  private readonly indexPath: string;
  private readonly envOverride?: NodeJS.ProcessEnv;

  constructor(hostDir: string, opts: { env?: NodeJS.ProcessEnv } = {}) {
    this.hostDir = path.resolve(hostDir);
    const ns = digest(this.hostDir).slice(0, 12);
    this.servicePrefix = `ADEPT.Science:${ns}:`;
    this.indexPath = path.join(this.hostDir, "keychain-refs.json");
    this.envOverride = opts.env;
  }

  private get runtimeEnv(): NodeJS.ProcessEnv {
    return this.envOverride ?? process.env;
  }

  private readRefIndex(): string[] {
    if (!fs.existsSync(this.indexPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.indexPath, "utf8"));
      if (Array.isArray(parsed?.refs)) {
        return parsed.refs.filter((r: unknown): r is string => typeof r === "string" && ENV_REF_RE.test(r));
      }
    } catch {
      // Unreadable index: list no references; the secrets themselves stay in the OS keychain.
    }
    return [];
  }

  private writeRefIndex(refs: string[]) {
    try {
      fs.mkdirSync(path.dirname(this.indexPath), { recursive: true });
      const unique = [...new Set(refs.filter(r => ENV_REF_RE.test(r)))].sort();
      const tmp = `${this.indexPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ schema: 1, refs: unique }, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, this.indexPath);
    } catch {
      // The index only lists references; the secrets themselves are already in the OS keychain.
    }
  }

  probe(): KeychainProbeInfo {
    if (process.platform === "win32") {
      const helper = findWinKeychainHelper();
      if (!helper) {
        return { available: false, backend: "none", reason: "Windows Credential Manager helper unavailable" };
      }
      const res = spawnSync(helper, ["--probe"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 8000,
      });
      if (res.status === 0) {
        return { available: true, backend: "windows-credman" };
      }
      return {
        available: false,
        backend: "none",
        reason: (res.stderr || res.stdout || "Windows Credential Manager probe failed").trim(),
      };
    }

    if (process.platform === "darwin") {
      if (!fs.existsSync("/usr/bin/security")) {
        return { available: false, backend: "none", reason: "macOS /usr/bin/security binary not found" };
      }
      const res = spawnSync("/usr/bin/security", ["default-keychain"], {
        encoding: "utf8",
        timeout: 5000,
        env: this.runtimeEnv,
      });
      if (res.status === 0) {
        return { available: true, backend: "macos-keychain" };
      }
      return {
        available: false,
        backend: "none",
        reason: (res.stderr || "macOS Keychain unavailable or locked").trim(),
      };
    }

    if (process.platform === "linux") {
      const env = this.runtimeEnv;
      if (!env.DBUS_SESSION_BUS_ADDRESS) {
        return {
          available: false,
          backend: "none",
          reason: "Linux Secret Service unavailable (DBUS_SESSION_BUS_ADDRESS is not set)",
        };
      }
      const check = spawnSync(
        "secret-tool",
        ["lookup", "service", `${this.servicePrefix}__probe__`, "account", "__probe__"],
        { encoding: "utf8", timeout: 4000, env },
      );
      if (check.error) {
        return {
          available: false,
          backend: "none",
          reason: `secret-tool unavailable: ${check.error.message}`,
        };
      }
      // secret-tool returns exit 0 (found) or exit 1 (not found, stderr empty) when Secret Service is healthy.
      // When D-Bus/keyring is locked or unreachable, stderr reports an error.
      const errText = (check.stderr || "").trim();
      if (check.status !== 0 && errText.length > 0) {
        return {
          available: false,
          backend: "none",
          reason: `Linux Secret Service error: ${errText}`,
        };
      }
      return { available: true, backend: "linux-secret-service" };
    }

    return {
      available: false,
      backend: "none",
      reason: `Unsupported OS keychain platform: ${process.platform}`,
    };
  }

  set(envRef: string, secret: string): void {
    const ref = validateEnvRef(envRef);
    if (typeof secret !== "string" || secret.length === 0) {
      throw new ServiceError("INVALID_REQUEST", "Secret value must be non-empty");
    }
    const info = this.probe();
    if (!info.available) {
      throw new ServiceError("KEYCHAIN_UNAVAILABLE", info.reason || "OS Keychain is unavailable");
    }

    if (info.backend === "windows-credman") {
      const helper = findWinKeychainHelper()!;
      const res = spawnSync(helper, ["--set", `${this.servicePrefix}${ref}`], {
        input: Buffer.from(secret, "utf8"),
        encoding: "utf8",
        windowsHide: true,
        timeout: 10_000,
      });
      if (res.status !== 0) {
        throw new ServiceError("KEYCHAIN_UNAVAILABLE", "Failed to store credential in Windows Credential Manager");
      }
      return;
    }

    if (info.backend === "macos-keychain") {
      // Pass secret via stdin to `/usr/bin/security -i` so it NEVER appears in process argv.
      const service = this.servicePrefix.slice(0, -1);
      const escapedSecret = secret.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const script = `add-generic-password -U -s "${service}" -a "${ref}" -w "${escapedSecret}"\n`;
      const res = spawnSync("/usr/bin/security", ["-i"], {
        input: script,
        encoding: "utf8",
        timeout: 10_000,
        env: this.runtimeEnv,
      });
      if (res.status !== 0) {
        throw new ServiceError("KEYCHAIN_UNAVAILABLE", "Failed to store credential in macOS Keychain");
      }
      this.writeRefIndex([...this.readRefIndex(), ref]);
      return;
    }

    if (info.backend === "linux-secret-service") {
      const service = this.servicePrefix.slice(0, -1);
      const res = spawnSync(
        "secret-tool",
        ["store", `--label=ADEPT Science ${ref}`, "service", service, "account", ref],
        {
          input: secret,
          encoding: "utf8",
          timeout: 10_000,
          env: this.runtimeEnv,
        },
      );
      if (res.status !== 0) {
        throw new ServiceError("KEYCHAIN_UNAVAILABLE", "Failed to store credential in Linux Secret Service");
      }
      this.writeRefIndex([...this.readRefIndex(), ref]);
      return;
    }

    throw new ServiceError("KEYCHAIN_UNAVAILABLE", "OS Keychain is unavailable");
  }

  get(envRef: string): string | null {
    const ref = validateEnvRef(envRef);
    const info = this.probe();
    if (!info.available) return null;

    if (info.backend === "windows-credman") {
      const helper = findWinKeychainHelper();
      if (!helper) return null;
      const res = spawnSync(helper, ["--get", `${this.servicePrefix}${ref}`], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 8000,
      });
      if (res.status !== 0) return null;
      return res.stdout || null;
    }

    if (info.backend === "macos-keychain") {
      const service = this.servicePrefix.slice(0, -1);
      const res = spawnSync("/usr/bin/security", ["find-generic-password", "-s", service, "-a", ref, "-w"], {
        encoding: "utf8",
        timeout: 8000,
        env: this.runtimeEnv,
      });
      if (res.status !== 0) return null;
      return (res.stdout || "").replace(/\r?\n$/, "") || null;
    }

    if (info.backend === "linux-secret-service") {
      const service = this.servicePrefix.slice(0, -1);
      const res = spawnSync("secret-tool", ["lookup", "service", service, "account", ref], {
        encoding: "utf8",
        timeout: 8000,
        env: this.runtimeEnv,
      });
      if (res.status !== 0) return null;
      return (res.stdout || "").replace(/\r?\n$/, "") || null;
    }

    return null;
  }

  delete(envRef: string): boolean {
    const ref = validateEnvRef(envRef);
    const info = this.probe();
    if (!info.available) {
      throw new ServiceError("KEYCHAIN_UNAVAILABLE", info.reason || "OS Keychain is unavailable");
    }

    if (info.backend === "windows-credman") {
      const helper = findWinKeychainHelper()!;
      const res = spawnSync(helper, ["--delete", `${this.servicePrefix}${ref}`], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 8000,
      });
      return res.status === 0;
    }

    if (info.backend === "macos-keychain") {
      const service = this.servicePrefix.slice(0, -1);
      const res = spawnSync("/usr/bin/security", ["delete-generic-password", "-s", service, "-a", ref], {
        encoding: "utf8",
        timeout: 8000,
        env: this.runtimeEnv,
      });
      this.writeRefIndex(this.readRefIndex().filter(r => r !== ref));
      return res.status === 0;
    }

    if (info.backend === "linux-secret-service") {
      const service = this.servicePrefix.slice(0, -1);
      const existed = this.get(ref) !== null;
      spawnSync("secret-tool", ["clear", "service", service, "account", ref], {
        encoding: "utf8",
        timeout: 8000,
        env: this.runtimeEnv,
      });
      this.writeRefIndex(this.readRefIndex().filter(r => r !== ref));
      return existed;
    }

    return false;
  }

  listRefs(): string[] {
    const info = this.probe();
    if (!info.available) return [];

    if (info.backend === "windows-credman") {
      const helper = findWinKeychainHelper();
      if (!helper) return [];
      const res = spawnSync(helper, ["--list", this.servicePrefix], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 8000,
      });
      if (res.status !== 0) return [];
      try {
        const targets = JSON.parse(res.stdout || "[]") as string[];
        return targets
          .filter(t => t.startsWith(this.servicePrefix))
          .map(t => t.slice(this.servicePrefix.length))
          .filter(r => ENV_REF_RE.test(r))
          .sort();
      } catch {
        return [];
      }
    }

    // macOS & Linux: verify each indexed ref still exists in OS keychain
    const indexed = this.readRefIndex();
    const present = indexed.filter(ref => this.get(ref) !== null);
    if (present.length !== indexed.length) {
      this.writeRefIndex(present);
    }
    return present.sort();
  }
}

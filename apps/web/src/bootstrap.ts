import type { ApprovalNotice, ApprovalTarget } from "./lib/approvalNotice.ts";

export type BootstrapConfig = {
  wsUrl: string;
  token: string;
  initialProject?: string;
  clientKind: "desktop" | "web";
  platform?: string;
  probeMode?: string;
};

declare global {
  interface Window {
    adeptDesktop?: {
      bootstrap: () => Promise<BootstrapConfig>;
      pickProject: () => Promise<string | null>;
      setTitleBarTheme?: (theme: "dark" | "light") => Promise<void>;
      approvalNotice?: (notice: ApprovalNotice) => Promise<void>;
      onApprovalOpen?: (open: (target: ApprovalTarget) => void) => () => void;
      setSecret?: (envRef: string, value: string) => Promise<any>;
      deleteSecret?: (envRef: string) => Promise<any>;
      updateSecurityPolicy?: (patch: unknown, expectedRevision?: number) => Promise<any>;
      finishTrial?: (report: unknown) => Promise<void>;
    };
    frameComplete?: boolean;
  }
}

const SESSION_KEY = "adept.web.bootstrap.v1";

export async function resolveBootstrap(): Promise<BootstrapConfig> {
  if (window.adeptDesktop?.bootstrap) {
    return await window.adeptDesktop.bootstrap();
  }

  const hash = window.location.hash.replace(/^#/, "");
  if (hash) {
    const params = new URLSearchParams(hash);
    const wsUrl = params.get("ws") || "";
    const token = params.get("token") || "";
    const initialProject = params.get("project") || undefined;
    if (wsUrl && token) {
      const cfg: BootstrapConfig = { wsUrl, token, initialProject, clientKind: "web" };
      try {
        window.sessionStorage.setItem(SESSION_KEY, JSON.stringify(cfg));
      } catch {}
      try {
        window.history.replaceState(null, "", window.location.pathname + window.location.search);
      } catch {}
      return cfg;
    }
  }

  try {
    const raw = window.sessionStorage.getItem(SESSION_KEY);
    if (raw) return JSON.parse(raw) as BootstrapConfig;
  } catch {}

  throw new Error("Missing ADEPT host connection config (wsUrl + token)");
}

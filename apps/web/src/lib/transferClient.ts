import type {
  DesktopAnswer,
  RestoreReport,
  TransferOptionsInput,
  TransferPlan,
  TransferProgress,
  TransferStatusResult,
} from "../../../../packages/contracts/src/browser.ts";
import type { BootstrapConfig, DesktopArchiveHandle, DesktopTransferRebindSource } from "../bootstrap.ts";
import { ClientRpcError, type WsTransportClient } from "../transport/client.ts";

function unwrapDesktop<T>(answer: DesktopAnswer<T>): T {
  if (!answer.ok) throw new ClientRpcError(answer.failure);
  return answer.result;
}

export function isDesktopTransferAvailable(): boolean {
  return Boolean(
    typeof window !== "undefined" &&
    window.adeptDesktop?.transferPlan &&
    window.adeptDesktop?.transferStart &&
    window.adeptDesktop?.transferPickSave &&
    window.adeptDesktop?.transferPickOpen &&
    window.adeptDesktop?.transferPickDest,
  );
}

/** Derives the host HTTP origin from the bootstrap WebSocket URL (`ws://127.0.0.1:port/ws` -> `http://127.0.0.1:port`). */
export function httpOriginFromWsUrl(wsUrl: string): string {
  const url = new URL(wsUrl);
  url.protocol = url.protocol === "wss:" ? "https:" : "http:";
  url.pathname = "";
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

/** Formats exact base-10 byte counts (including >4 GiB 64-bit integers) into human-readable units. */
export function formatByteSize(raw: string | number | bigint | undefined): string {
  if (raw === undefined || raw === null || raw === "") return "0 B";
  let value: bigint;
  try {
    value =
      typeof raw === "bigint" ? raw : typeof raw === "number" ? BigInt(Math.max(0, Math.trunc(raw))) : BigInt(raw);
  } catch {
    return "0 B";
  }
  if (value < 0n) value = 0n;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let unitIndex = 0;
  let scaled = value;
  let remainder = 0n;
  while (scaled >= 1024n && unitIndex < units.length - 1) {
    remainder = scaled % 1024n;
    scaled /= 1024n;
    unitIndex++;
  }
  if (unitIndex === 0) return `${scaled.toString()} B`;
  const tenths = (remainder * 10n) / 1024n;
  return `${scaled.toString()}.${tenths.toString()} ${units[unitIndex]}`;
}

/** Computes a bounded 0..100 integer progress percent safely using BigInt for >4 GiB transfers. */
export function progressPercent(processedRaw: string, totalRaw: string): number {
  try {
    const processed = BigInt(processedRaw || "0");
    const total = BigInt(totalRaw || "0");
    if (total <= 0n) return 0;
    if (processed >= total) return 100;
    return Number((processed * 100n) / total);
  } catch {
    return 0;
  }
}

export async function pickDesktopSave(suggestedName?: string): Promise<DesktopArchiveHandle | null> {
  return unwrapDesktop(await window.adeptDesktop!.transferPickSave!(suggestedName));
}

export async function pickDesktopOpen(): Promise<DesktopArchiveHandle | null> {
  return unwrapDesktop(await window.adeptDesktop!.transferPickOpen!());
}

export async function pickDesktopDest(suggestedName?: string): Promise<DesktopArchiveHandle | null> {
  return unwrapDesktop(await window.adeptDesktop!.transferPickDest!(suggestedName));
}

export async function planTransfer(
  client: WsTransportClient,
  params: {
    direction: "export" | "import";
    sourceProjectId?: string;
    handleId?: string;
    destHandleId?: string;
    options?: TransferOptionsInput;
  },
): Promise<TransferPlan> {
  if (isDesktopTransferAvailable()) {
    return unwrapDesktop(await window.adeptDesktop!.transferPlan!(params));
  }
  return await client.request("project.transfer.plan", params);
}

export async function startTransfer(
  client: WsTransportClient,
  params: {
    planId: string;
    planDigest: string;
    requestId: string;
    handleId?: string;
    destHandleId?: string;
    onProjectIdConflict?: "fail" | "inspect-only" | "close-existing";
    verifyOnly?: boolean;
  },
): Promise<TransferProgress> {
  if (isDesktopTransferAvailable()) {
    return unwrapDesktop(await window.adeptDesktop!.transferStart!(params));
  }
  return await client.request("project.transfer.start", {
    planId: params.planId,
    planDigest: params.planDigest,
    requestId: params.requestId,
    ...(params.destHandleId ? { destHandleId: params.destHandleId } : {}),
    ...(params.onProjectIdConflict ? { onProjectIdConflict: params.onProjectIdConflict } : {}),
    ...(typeof params.verifyOnly === "boolean" ? { verifyOnly: params.verifyOnly } : {}),
  });
}

export async function getTransferStatus(
  client: WsTransportClient,
  params: { operationId?: string; targetProjectId?: string } = {},
): Promise<TransferStatusResult> {
  if (window.adeptDesktop?.transferStatus) {
    return unwrapDesktop(await window.adeptDesktop.transferStatus(params));
  }
  return await client.request("project.transfer.status", params);
}

export async function cancelTransfer(client: WsTransportClient, operationId: string): Promise<TransferProgress> {
  if (window.adeptDesktop?.transferCancel) {
    return unwrapDesktop(await window.adeptDesktop.transferCancel(operationId));
  }
  return await client.request("project.transfer.cancel", { operationId });
}

export async function getTransferReport(client: WsTransportClient, operationId: string): Promise<RestoreReport> {
  if (window.adeptDesktop?.transferReport) {
    return unwrapDesktop(await window.adeptDesktop.transferReport(operationId));
  }
  return await client.request("project.transfer.report", { operationId });
}

export async function rebindExternalDatasetDesktop(
  projectId: string,
  source: DesktopTransferRebindSource,
): Promise<unknown> {
  if (!window.adeptDesktop?.transferRebind) {
    throw new Error("Local dataset rebind is available in the Desktop application");
  }
  return unwrapDesktop(await window.adeptDesktop.transferRebind(projectId, source));
}

export type WebUploadReceipt = {
  handleId: string;
  displayName: string;
  bytes: string;
  sha256: string;
  expiresAt: string;
};

/**
 * Streams a browser `File` directly to the host's `/transfer/upload` endpoint without base64, RPC, or localStorage
 * buffering. Returns an opaque `handleId` for `project.transfer.plan`.
 */
export async function uploadWebArchive(
  bootstrap: BootstrapConfig,
  file: File,
  signal?: AbortSignal,
): Promise<WebUploadReceipt> {
  const origin = httpOriginFromWsUrl(bootstrap.wsUrl);
  const res = await fetch(`${origin}/transfer/upload`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${bootstrap.token}`,
      "X-Adept-Filename": encodeURIComponent(file.name),
      "Content-Type": "application/octet-stream",
    },
    body: file,
    signal,
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const errJson = (await res.json()) as { error?: string; message?: string };
      msg = errJson.message || errJson.error || msg;
    } catch {
      // keep HTTP status
    }
    throw new Error(msg);
  }
  return (await res.json()) as WebUploadReceipt;
}

type SaveFilePickerWindow = Window & {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    types?: Array<{ description?: string; accept: Record<string, string[]> }>;
  }) => Promise<{ createWritable: () => Promise<WritableStream<Uint8Array>> }>;
};

/**
 * Streams an exported `.adept` archive from `/transfer/download/<destHandleId>` with Bearer authentication.
 * Uses File System Access streaming pipe when supported by Chromium, falling back to an object URL download.
 */
export async function downloadWebArchive(
  bootstrap: BootstrapConfig,
  destHandleId: string,
  suggestedName: string,
): Promise<void> {
  const origin = httpOriginFromWsUrl(bootstrap.wsUrl);
  const res = await fetch(`${origin}/transfer/download/${encodeURIComponent(destHandleId)}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${bootstrap.token}`,
    },
  });
  if (!res.ok) {
    throw new Error(`Download failed (HTTP ${res.status})`);
  }
  const safeName = /\.adept$/i.test(suggestedName) ? suggestedName : `${suggestedName || "project"}.adept`;
  const picker = (window as SaveFilePickerWindow).showSaveFilePicker;
  if (picker && res.body) {
    try {
      const fileHandle = await picker({
        suggestedName: safeName,
        types: [
          {
            description: "ADEPT Science Project Archive",
            accept: { "application/vnd.adept.science.project+zip": [".adept"] },
          },
        ],
      });
      const writable = await fileHandle.createWritable();
      await res.body.pipeTo(writable);
      return;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        await res.body.cancel().catch(() => {});
        return;
      }
      // Fall through to object URL fallback if picker unavailable or blocked.
    }
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = safeName;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
}

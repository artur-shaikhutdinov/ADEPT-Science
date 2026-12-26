import * as fs from "node:fs";
import path from "node:path";
import type { McpServerConfig } from "../../contracts/src/index.ts";
import { replaceFile } from "../../storage/src/index.ts";

export function materializeMcpConfig(
  projectRoot: string,
  scienceMcpPath: string | null,
): { configPath: string; servers: McpServerConfig[] } {
  const adeptDir = path.join(projectRoot, ".adept");
  fs.mkdirSync(adeptDir, { recursive: true });
  const configPath = path.join(adeptDir, "mcp.json");
  const servers: McpServerConfig[] = [];
  if (scienceMcpPath && fs.existsSync(scienceMcpPath)) {
    servers.push({
      name: "adept-science",
      command: process.execPath,
      args: [scienceMcpPath],
      env: { ADEPT_PROJECT_ROOT: projectRoot },
    });
  }
  const mcpJson = {
    mcpServers: Object.fromEntries(
      servers.map(s => [
        s.name,
        {
          command: s.command,
          args: s.args,
          ...(s.env ? { env: s.env } : {}),
        },
      ]),
    ),
  };
  try {
    replaceFile(configPath, JSON.stringify(mcpJson, null, 2) + "\n");
  } catch {
    // The MCP config is a convenience for the harness; the turn runs without it.
  }
  return { configPath, servers };
}

export function materializePlaybook(projectRoot: string): string {
  const adeptDir = path.join(projectRoot, ".adept");
  fs.mkdirSync(adeptDir, { recursive: true });
  const playbookPath = path.join(adeptDir, "PLAYBOOK.md");
  if (!fs.existsSync(playbookPath)) {
    const content = [
      "# ADEPT Science Research Playbook",
      "",
      "- **Permission default:** `supervised` (never escalate beyond parent session ceiling).",
      "- **Verification:** Validate symbolic derivations with SymPy CAS and physical dimensions with Pint SI (`adept-science` MCP server).",
      '- **Provenance:** Reference runs as `<run:ID/>`, files as `<file path="..."/>`, and claims as `<claim:ID/>`.',
      "- **Adversarial Review:** Independent cross-harness reviews evaluate frozen `EvidencePacket` digests without author chat history.",
      "- **Plan Gate:** In `plan` mode, emit a structured plan (title, summary, numbered steps) and wait for explicit approval before mutating files.",
      "",
    ].join("\n");
    try {
      fs.writeFileSync(playbookPath, content, "utf8");
    } catch {
      // The playbook is a convenience for the harness; the turn runs without it.
    }
  }
  return playbookPath;
}

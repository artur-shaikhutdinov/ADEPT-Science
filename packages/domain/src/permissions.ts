import { PERMISSION_RANK, ServiceError, type PermissionMode } from "../../contracts/src/index.ts";

export function enforcePermissionCeiling(parentMode: PermissionMode, requestedMode: PermissionMode): PermissionMode {
  if (PERMISSION_RANK[requestedMode] > PERMISSION_RANK[parentMode]) {
    throw new ServiceError(
      "SANDBOX_DENIED",
      `Delegated permission mode '${requestedMode}' exceeds parent mode '${parentMode}'`,
      { parentMode, requestedMode },
    );
  }
  return requestedMode;
}

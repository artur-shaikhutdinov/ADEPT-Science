import React from "react";
import type { RequestedPermission } from "../../../../packages/contracts/src/browser.ts";
import type { Translate } from "../i18n/index.ts";
import { permissionText, visibleText } from "../lib/approvals.ts";

/** All permissions that an agent asks for. The paths are its text, so each stands apart from ours. */
export function PermissionList(props: { t: Translate; permissions: readonly RequestedPermission[] | undefined }) {
  if (!props.permissions?.length) return null;
  return (
    <div className="approval-permissions" data-testid="approval-permissions">
      <span className="muted">{props.t("approval.permissionsTitle")}</span>
      <ul>
        {props.permissions.map((p, i) => (
          <li key={i}>
            {permissionText(props.t, p.access)}
            {p.access !== "network" && (
              <>
                {": "}
                <bdi dir="ltr" className="mono approval-permission-path">
                  {visibleText(p.path)}
                </bdi>
              </>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

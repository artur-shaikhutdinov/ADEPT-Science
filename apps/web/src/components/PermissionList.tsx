import React from "react";
import type { RequestedPermission } from "../../../../packages/contracts/src/browser.ts";
import type { Translate } from "../i18n/index.ts";
import { environmentToShow, permissionText, visibleText } from "../lib/approvals.ts";

/**
 * The environment of a request, unless it is the local one, and then all permissions that the agent asks for, if it does.
 * The paths and the name are its text, so each stands apart from ours.
 */
export function PermissionList(props: {
  t: Translate;
  permissions: readonly RequestedPermission[] | undefined;
  environment: string | null | undefined;
}) {
  const environment = environmentToShow(props.environment);
  const permissions = props.permissions ?? [];
  if (environment === undefined && !permissions.length) return null;
  return (
    <div className="approval-permissions" data-testid="approval-permissions">
      {environment !== undefined && (
        <div className="approval-environment" data-testid="approval-environment">
          {environment === null ? (
            props.t("approval.environmentUnknown")
          ) : (
            <>
              {props.t("approval.environmentStated")}
              {": "}
              <bdi dir="ltr" className="mono approval-permission-path">
                {environment}
              </bdi>
            </>
          )}{" "}
          <span className="muted">{props.t("approval.environmentHint")}</span>
        </div>
      )}
      {permissions.length > 0 && (
        <>
          <span className="muted">{props.t("approval.permissionsTitle")}</span>
          <ul>
            {permissions.map((p, i) => (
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
        </>
      )}
    </div>
  );
}

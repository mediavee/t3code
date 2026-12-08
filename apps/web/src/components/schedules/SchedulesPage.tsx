import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { CalendarClockIcon } from "lucide-react";

import { isElectron } from "~/env";
import type { EnvironmentId, ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { useEnvironments } from "../../state/environments";
import { ScheduledTasksSettings } from "../settings/ScheduledTasksSettings";
import { SettingsScopeProvider } from "../settings/SettingsScopeContext";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";

export function SchedulesPage(target: {
  readonly environmentId?: EnvironmentId | undefined;
  readonly taskId?: ScheduledTaskId | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const mainArea = workspaceAreaProps("main", 1, gt`Schedules`);
  const { environments } = useEnvironments();
  const effectiveMachine =
    (target.environmentId !== undefined &&
    environments.some((env) => env.environmentId === target.environmentId)
      ? target.environmentId
      : environments[0]?.environmentId) ?? undefined;
  const setSelectedMachine = (machine: EnvironmentId) => {
    void navigate({
      to: "/schedules",
      search: { environmentId: machine },
      replace: true,
    });
  };

  const search = effectiveMachine !== undefined ? { machine: effectiveMachine } : {};

  return (
    <SidebarInset {...mainArea} className="flex h-dvh min-h-0 flex-col">
      <WorkspacePageHeader electron={isElectron} className="border-b border-border select-none">
        <div className="flex min-w-0 items-center gap-2">
          <CalendarClockIcon className="size-4 shrink-0 text-muted-foreground" />
          <h1 className="truncate text-sm font-medium text-foreground">
            <T>Schedules</T>
          </h1>
        </div>

        {environments.length > 1 && effectiveMachine !== undefined ? (
          <div className="ms-auto flex items-center gap-2 [-webkit-app-region:no-drag]">
            <Select
              value={effectiveMachine}
              onValueChange={(value) => {
                if (value) setSelectedMachine(value as EnvironmentId);
              }}
            >
              <SelectTrigger size="sm" className="w-44" aria-label={gt`Environment`}>
                <SelectValue>
                  {() =>
                    environments.find((env) => env.environmentId === effectiveMachine)?.label ??
                    effectiveMachine
                  }
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {environments.map((env) => (
                  <SelectItem key={env.environmentId} value={env.environmentId}>
                    {env.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        ) : null}
      </WorkspacePageHeader>

      <div className="min-h-0 flex-1 overflow-y-auto">
        <SettingsScopeProvider
          search={search}
          singleEnvironment
          deviceOnly={false}
          onChange={(next) => {
            if (next.machine !== undefined && next.machine !== "all") {
              setSelectedMachine(next.machine as EnvironmentId);
            }
          }}
        >
          <ScheduledTasksSettings
            environmentId={effectiveMachine}
            taskId={effectiveMachine === target.environmentId ? target.taskId : undefined}
            returnTo="/schedules"
          />
        </SettingsScopeProvider>
      </div>
    </SidebarInset>
  );
}

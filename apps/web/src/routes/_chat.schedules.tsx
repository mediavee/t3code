import { createFileRoute } from "@tanstack/react-router";

import { SchedulesPage } from "../components/schedules/SchedulesPage";
import { validateScheduledTasksSearch } from "../components/settings/scheduledTasksSettings.logic";

function SchedulesRoute() {
  const target = Route.useSearch();
  return <SchedulesPage {...target} />;
}

export const Route = createFileRoute("/_chat/schedules")({
  validateSearch: validateScheduledTasksSearch,
  component: SchedulesRoute,
});

import type { BotId, EnvironmentId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { BotWorkspacePage } from "../components/bots/BotWorkspacePage";

function BotRouteComponent() {
  const { environmentId, botId } = Route.useParams();
  return (
    <BotWorkspacePage
      key={`${environmentId}:${botId}`}
      environmentId={environmentId as EnvironmentId}
      botId={botId as BotId}
    />
  );
}

export const Route = createFileRoute("/_chat/bots/$environmentId/$botId")({
  component: BotRouteComponent,
});

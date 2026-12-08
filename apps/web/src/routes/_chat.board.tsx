import { createFileRoute } from "@tanstack/react-router";

import { CommandBoardPage } from "../components/board/CommandBoardPage";

export const Route = createFileRoute("/_chat/board")({
  component: CommandBoardPage,
});

import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ComputerUseService from "../../../computerUse/ComputerUseService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ComputerUseToolkit } from "./tools.ts";

const mapError = (error: ComputerUseService.ComputerUseError) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "disabled" || error.code === "permission_denied"
        ? "capability_denied"
        : "invalid_request",
    message: error.message,
  });

const guardText = "control this machine's screen and keyboard";

export const layer = McpToolAccess.toLayer(ComputerUseToolkit, {
  computer_screen_info: McpToolAccess.writesOwnerWork(guardText, () =>
    Effect.flatMap(ComputerUseService.ComputerUseService, (service) =>
      service.screenInfo().pipe(Effect.mapError(mapError)),
    ),
  ),

  computer_screenshot: McpToolAccess.writesOwnerWork(guardText, (input) =>
    Effect.flatMap(ComputerUseService.ComputerUseService, (service) =>
      service.screenshot(input).pipe(Effect.mapError(mapError)),
    ),
  ),

  computer_click: McpToolAccess.writesOwnerWork(guardText, (input) =>
    Effect.flatMap(ComputerUseService.ComputerUseService, (service) =>
      service.click(input).pipe(Effect.mapError(mapError)),
    ),
  ),

  computer_type: McpToolAccess.writesOwnerWork(guardText, (input) =>
    Effect.flatMap(ComputerUseService.ComputerUseService, (service) =>
      service.type(input).pipe(Effect.mapError(mapError)),
    ),
  ),

  computer_key: McpToolAccess.writesOwnerWork(guardText, (input) =>
    Effect.flatMap(ComputerUseService.ComputerUseService, (service) =>
      service.key(input).pipe(Effect.mapError(mapError)),
    ),
  ),

  computer_scroll: McpToolAccess.writesOwnerWork(guardText, (input) =>
    Effect.flatMap(ComputerUseService.ComputerUseService, (service) =>
      service.scroll(input).pipe(Effect.mapError(mapError)),
    ),
  ),
});

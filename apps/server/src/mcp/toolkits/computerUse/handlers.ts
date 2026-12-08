import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ComputerUseService from "../../../computerUse/ComputerUseService.ts";
import { callerLinkOrigin } from "../../linkOrigin.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { assertLiveCaller, loadCaller } from "../../threadAccess.ts";
import { ComputerUseToolkit } from "./tools.ts";

const mapError = (error: ComputerUseService.ComputerUseError) =>
  new OrchestratorMcpFailure({
    code:
      error.code === "disabled" || error.code === "permission_denied"
        ? "capability_denied"
        : "invalid_request",
    message: error.message,
  });

const assertLocalFullAccessThread = Effect.gen(function* () {
  const context = yield* loadCaller();
  yield* assertLiveCaller(context);
  if (context.caller === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Computer Use is only available to active local threads, not external MCP clients.",
    });
  }
  if (callerLinkOrigin(context) !== undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "Computer Use cannot be invoked by threads started from a linked environment.",
    });
  }
  if ((context.scope.runtimeModeCeiling ?? "full-access") !== "full-access") {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "Computer Use is disabled when the environment runtime mode ceiling is below full-access.",
    });
  }
  if (
    context.limits.runtimeMode !== "full-access" ||
    context.limits.interactionMode !== "default"
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: `Computer Use requires a local full-access/default thread. This thread runs in ${context.limits.runtimeMode}/${context.limits.interactionMode}.`,
    });
  }
  return context.caller.id;
});

const localComputerUse = <P, A>(
  run: (
    service: ComputerUseService.ComputerUseServiceShape,
    input: P,
    leaseOwner: string,
  ) => Effect.Effect<A, ComputerUseService.ComputerUseError>,
) =>
  McpToolAccess.actsAsCaller((input: P) =>
    Effect.gen(function* () {
      const leaseOwner = yield* assertLocalFullAccessThread;
      const service = yield* ComputerUseService.ComputerUseService;
      return yield* run(service, input, leaseOwner).pipe(Effect.mapError(mapError));
    }),
  );

export const layer = McpToolAccess.toLayer(ComputerUseToolkit, {
  computer_screen_info: localComputerUse((service, input) => service.screenInfo(input)),
  computer_screenshot: localComputerUse((service, input, leaseOwner) =>
    service.screenshot({ ...input, leaseOwner }),
  ),
  computer_click: localComputerUse((service, input, leaseOwner) =>
    service.click({ ...input, leaseOwner }),
  ),
  computer_type: localComputerUse((service, input, leaseOwner) =>
    service.type({ ...input, leaseOwner }),
  ),
  computer_key: localComputerUse((service, input, leaseOwner) =>
    service.key({ ...input, leaseOwner }),
  ),
  computer_scroll: localComputerUse((service, input, leaseOwner) =>
    service.scroll({ ...input, leaseOwner }),
  ),
});

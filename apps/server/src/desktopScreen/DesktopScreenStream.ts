import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import {
  AuthDesktopOperateScope,
  AuthDesktopViewScope,
  AuthTerminalOperateScope,
} from "@t3tools/contracts/auth";
import {
  DESKTOP_STREAM_DISABLED_CLOSE_CODE,
  DESKTOP_STREAM_UNAVAILABLE_CLOSE_CODE,
  DesktopDisplayId,
  DesktopScreenInput,
} from "@t3tools/contracts/desktopScreen";
import { authenticateMediaRequest, failEnvironmentInternal } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import { makePreviewFrameWindow } from "../preview/PreviewFrameWindow.ts";
import { requestUrl } from "../requestUrl.ts";
import * as DesktopScreenService from "./DesktopScreenService.ts";

const DESKTOP_STREAM_ROUTE_PREFIX = "/api/desktop-stream";

const DEFAULT_QUALITY = 60;
const MAX_SOCKET_BUFFER_BYTES = 8 * 1024 * 1024;
const LATENCY_PROBE = new Uint8Array(0);
const textDecoder = new TextDecoder();
const decodeInput = Schema.decodeUnknownOption(DesktopScreenInput);
const decodeDisplayId = Schema.decodeUnknownOption(DesktopDisplayId);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const intParam = (params: URLSearchParams, name: string, fallback: number, max: number) => {
  const value = Number(params.get(name));
  return Number.isFinite(value) && value > 0 ? Math.min(Math.round(value), max) : fallback;
};

const isAck = (message: unknown) =>
  typeof message === "object" && message !== null && "type" in message && message.type === "ack";

const isPause = (message: unknown) =>
  typeof message === "object" && message !== null && "type" in message && message.type === "pause";

const isResume = (message: unknown) =>
  typeof message === "object" && message !== null && "type" in message && message.type === "resume";

const parseMessage = (chunk: Uint8Array | string): unknown => {
  try {
    return JSON.parse(typeof chunk === "string" ? chunk : textDecoder.decode(chunk));
  } catch {
    return null;
  }
};

// Request middleware owns tracing, including long-lived WebSocket sessions.
const makeHandler = Effect.fnUntraced(function* (
  service: DesktopScreenService.DesktopScreenService["Service"],
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const url = requestUrl(request);
  if (Option.isNone(url)) return HttpServerResponse.text("Bad Request", { status: 400 });
  if (
    url.value.pathname !== `${DESKTOP_STREAM_ROUTE_PREFIX}/ws` ||
    request.headers.upgrade?.toLowerCase() !== "websocket"
  ) {
    return HttpServerResponse.text("Not Found", { status: 404 });
  }
  // Accept terminal:operate alongside desktop:view/operate so pre-existing paired sessions work without re-pairing.
  const session = yield* authenticateMediaRequest([AuthDesktopViewScope, AuthTerminalOperateScope]);
  const params = url.value.searchParams;
  const canOperate =
    (session.scopes.includes(AuthDesktopOperateScope) ||
      session.scopes.includes(AuthTerminalOperateScope)) &&
    params.get("interactive") !== "false";
  const paused = params.get("paused") === "true";
  const displayIdParam = params.get("displayId");
  const displayId =
    displayIdParam !== null ? Option.getOrUndefined(decodeDisplayId(displayIdParam)) : undefined;
  const sessions = yield* SessionStore.SessionStore;

  const stream = Effect.scoped(
    Effect.gen(function* () {
      const attached = yield* service
        .attachViewer({
          canOperate,
          displayId,
          maxWidth: intParam(params, "maxWidth", 1280, 1920),
          maxHeight: intParam(params, "maxHeight", 800, 1200),
          quality: intParam(params, "quality", DEFAULT_QUALITY, 95),
          maxFps: intParam(params, "maxFps", 18, 30),
          ...(paused ? { paused: true } : {}),
        })
        .pipe(
          Effect.map((viewer) => ({ _tag: "attached" as const, viewer })),
          Effect.catchTags({
            DesktopScreenDisabledError: (error) =>
              Effect.succeed({ _tag: "disabled" as const, message: error.message }),
            DesktopScreenUnavailableError: (error) =>
              Effect.succeed({ _tag: "unavailable" as const, message: error.message }),
            DesktopScreenDriverError: (error) =>
              Effect.succeed({ _tag: "unavailable" as const, message: error.message }),
          }),
        );

      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      // JPEGs are already compressed; disabling permessage-deflate bounds pending writes cleanly.
      delete incoming.headers["sec-websocket-extensions"];
      const transport = incoming.socket;
      const socket = yield* request.upgrade;
      const reader = yield* socket.reader;
      const writer = yield* socket.writer;

      if (attached._tag === "disabled") {
        yield* writer.write(
          encodeJson({ type: "error", code: "disabled", message: attached.message }),
        );
        yield* writer.write(
          new Socket.CloseEvent(DESKTOP_STREAM_DISABLED_CLOSE_CODE, "desktop screen disabled"),
        );
        return HttpServerResponse.empty();
      }
      if (attached._tag === "unavailable") {
        yield* writer.write(
          encodeJson({ type: "error", code: "unavailable", message: attached.message }),
        );
        yield* writer.write(
          new Socket.CloseEvent(
            DESKTOP_STREAM_UNAVAILABLE_CLOSE_CODE,
            "desktop screen unavailable",
          ),
        );
        return HttpServerResponse.empty();
      }

      const viewer = attached.viewer;
      const window = makePreviewFrameWindow();
      let streamPaused = paused;
      let pendingFrame: Uint8Array | null = null;
      const disconnectSlowViewer = Effect.sync(() => transport.destroy()).pipe(
        Effect.andThen(Effect.interrupt),
      );

      const writeAll = (messages: Parameters<typeof writer.writeAll>[0]) =>
        Effect.suspend(() => {
          let bytes = 0;
          for (const data of messages) {
            bytes += (typeof data === "string" ? Buffer.byteLength(data) : data.byteLength) + 14;
          }
          if (transport.writableLength + bytes > MAX_SOCKET_BUFFER_BYTES) {
            return disconnectSlowViewer;
          }
          return writer.writeAll(messages);
        });
      const write = (data: Uint8Array | string) => writeAll([data]);

      const sendFrame = Effect.fnUntraced(function* (jpeg: Uint8Array, now: number) {
        const probing = window.idle();
        if (probing) window.sent(now, true);
        window.sent(now, false);
        yield* writeAll(probing ? [LATENCY_PROBE, jpeg] : [jpeg]);
      });

      const sendEvents = Queue.take(viewer.events).pipe(
        Effect.flatMap((event) => {
          if (event._tag === "disabled") {
            return writer
              .write(
                new Socket.CloseEvent(
                  DESKTOP_STREAM_DISABLED_CLOSE_CODE,
                  "desktop screen disabled",
                ),
              )
              .pipe(Effect.andThen(Effect.interrupt));
          }
          const { _tag: type, ...data } = event;
          return write(encodeJson({ type, ...data }));
        }),
      );

      const sendFrames = Effect.zip(Queue.take(viewer.frames), Clock.currentTimeMillis).pipe(
        Effect.flatMap(([jpeg, now]) => {
          if (streamPaused) return Effect.void;
          if (!window.canSend(now)) {
            pendingFrame = jpeg;
            return Effect.void;
          }
          pendingFrame = null;
          return sendFrame(jpeg, now);
        }),
      );

      const receive = Effect.fnUntraced(function* (chunk: Uint8Array | string) {
        const message = parseMessage(chunk);
        if (isPause(message) || isResume(message)) {
          const nextPaused = isPause(message);
          streamPaused = nextPaused;
          if (nextPaused) pendingFrame = null;
          return yield* viewer.setPaused(nextPaused).pipe(Effect.forkScoped, Effect.asVoid);
        }
        if (!isAck(message)) {
          const decoded = decodeInput(message);
          if (Option.isNone(decoded)) return;
          return yield* viewer.input(decoded.value).pipe(
            Effect.catch((error) =>
              write(
                encodeJson({
                  type: "error",
                  code: error._tag,
                  message: error.message,
                }),
              ).pipe(Effect.ignore),
            ),
            Effect.forkScoped,
            Effect.asVoid,
          );
        }
        const now = yield* Clock.currentTimeMillis;
        window.acked(now);
        const next = !streamPaused && window.canSend(now) ? pendingFrame : null;
        if (next !== null) {
          pendingFrame = null;
          yield* sendFrame(next, now);
        }
      });

      const receiveInput = reader.pull.pipe(
        Effect.flatMap((chunks) => Effect.forEach(chunks, receive, { discard: true })),
      );

      return yield* Effect.raceAll([
        Effect.forever(sendEvents),
        Effect.forever(sendFrames),
        Effect.forever(receiveInput),
      ]).pipe(Effect.onInterrupt(() => Effect.sync(() => transport.destroy())));
    }),
  ).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty()));

  return yield* Effect.raceFirst(
    stream,
    sessions.awaitInvalidation(session.sessionId).pipe(
      Effect.as(HttpServerResponse.empty()),
      Effect.catchTags({
        SessionCredentialVerificationError: (error) =>
          failEnvironmentInternal("internal_error", error),
      }),
    ),
  );
});

export const routeLayer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const service = yield* DesktopScreenService.DesktopScreenService;
    yield* router.add("GET", `${DESKTOP_STREAM_ROUTE_PREFIX}/ws`, makeHandler(service));
  }),
);

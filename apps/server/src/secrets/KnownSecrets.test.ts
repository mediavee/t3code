import { assert, it } from "@effect/vitest";
import * as SecretResolverCore from "@t3tools/secret-provider-core/server/SecretResolver";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSettings from "../serverSettings.ts";
import * as KnownSecrets from "./KnownSecrets.ts";
import * as SecretResolver from "./SecretResolver.ts";
import { redactSecrets } from "./secretRedaction.ts";

const providerInstances = {
  [ProviderInstanceId.make("codex_work")]: {
    driver: ProviderDriverKind.make("codex"),
    environment: [
      { name: "OPENAI_API_KEY", value: "fake-env-key-2222", sensitive: true },
      { name: "CODEX_HOME", value: "/home/me/.codex-work", sensitive: false },
    ],
    config: {},
  },
};

it.effect("masks sensitive provider environment values, not the others", () =>
  Effect.gen(function* () {
    const known = yield* KnownSecrets.KnownSecrets;
    assert.deepEqual(yield* known.current, ["fake-env-key-2222"]);
  }).pipe(
    Effect.provide(
      KnownSecrets.layer.pipe(Layer.provide(ServerSettings.layerTest({ providerInstances }))),
    ),
  ),
);

const stdioServer = (secret: string) => ({
  transport: {
    type: "stdio" as const,
    command: "mcp-server",
    env: [
      { name: "API_KEY", value: secret, sensitive: true, valueRedacted: true },
      { name: "LOG_DIR", value: "/var/log/mcp-plain", sensitive: false },
    ],
  },
});
const httpServer = (secret: string) => ({
  transport: {
    type: "http" as const,
    url: "https://mcp.example.test",
    headers: [
      { name: "Authorization", value: secret, sensitive: true, valueRedacted: true },
      { name: "X-Workspace", value: "workspace-plain", sensitive: false },
    ],
  },
});

it.effect("masks sensitive MCP server values, global and per project, not the others", () =>
  Effect.gen(function* () {
    const known = yield* KnownSecrets.KnownSecrets;
    const values = yield* known.current;
    assert.sameMembers(
      [...(values ?? [])],
      [
        "fake-env-key-2222",
        "fake-mcp-env-4444",
        "fake-mcp-header-5555",
        "fake-project-env-6666",
        "fake-project-header-7777",
      ],
    );
    const output = [
      "fake-mcp-env-4444 fake-mcp-header-5555",
      "fake-project-env-6666 fake-project-header-7777",
      "/var/log/mcp-plain workspace-plain",
    ].join("\n");
    assert.strictEqual(
      redactSecrets(output, values ?? []),
      "[redacted] [redacted]\n[redacted] [redacted]\n/var/log/mcp-plain workspace-plain",
    );
  }).pipe(
    Effect.provide(
      KnownSecrets.layer.pipe(
        Layer.provide(
          ServerSettings.layerTest({
            providerInstances,
            mcpServers: {
              files: stdioServer("fake-mcp-env-4444"),
              docs: httpServer("fake-mcp-header-5555"),
            },
            projectSettingsOverrides: {
              [ProjectId.make("project-1")]: {
                mcpServers: {
                  files: stdioServer("fake-project-env-6666"),
                  linear: httpServer("fake-project-header-7777"),
                },
              },
            },
          }),
        ),
      ),
    ),
  ),
);

it.effect("masks an MCP server's OAuth client secret", () =>
  Effect.gen(function* () {
    const known = yield* KnownSecrets.KnownSecrets;
    const values = yield* known.current;
    assert.strictEqual(
      redactSecrets("secret=fake-oauth-secret-8888 client=docs-client", values ?? []),
      "secret=[redacted] client=docs-client",
    );
  }).pipe(
    Effect.provide(
      KnownSecrets.layer.pipe(
        Layer.provide(
          ServerSettings.layerTest({
            mcpServers: {
              docs: {
                transport: {
                  type: "http" as const,
                  url: "https://mcp.example.test",
                  headers: [],
                  oauth: {
                    clientId: "docs-client",
                    clientSecret: {
                      value: "fake-oauth-secret-8888",
                      sensitive: true,
                      valueRedacted: true,
                    },
                  },
                },
              },
            },
          }),
        ),
      ),
    ),
  ),
);

it.effect("masks nothing once the setting is off", () =>
  Effect.gen(function* () {
    const known = yield* KnownSecrets.KnownSecrets;
    yield* known.remember(["fake-answer-1111"]);
    assert.isNull(yield* known.current);
  }).pipe(
    Effect.provide(
      KnownSecrets.layer.pipe(
        Layer.provide(
          ServerSettings.layerTest({ providerInstances, maskSecretsInToolOutput: false }),
        ),
      ),
    ),
  ),
);

it.effect("remembers each value read through a secret reference", () =>
  Effect.gen(function* () {
    const resolver = yield* SecretResolverCore.SecretResolver;
    const known = yield* KnownSecrets.KnownSecrets;
    const reference = { provider: SecretProviderId.make("vault"), reference: "fake://token" };
    assert.deepEqual(yield* resolver.read([reference, reference]), ["fake-vault-3333", undefined]);
    assert.deepEqual(yield* known.current, ["fake-vault-3333"]);
  }).pipe(
    Effect.provide(
      SecretResolver.rememberingReads(
        Layer.succeed(
          SecretResolverCore.SecretResolver,
          SecretResolverCore.SecretResolver.of({
            read: () => Effect.succeed(["fake-vault-3333", undefined]),
            invalidate: () => Effect.void,
            label: (provider) => Effect.succeed(provider),
          }),
        ),
      ).pipe(Layer.provideMerge(KnownSecrets.layerTest())),
    ),
  ),
);

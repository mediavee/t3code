// oxlint-disable effecttsgo/node-builtin-import -- An electron-builder hook, called outside any Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import type { SignOptions } from "@electron/osx-sign";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);

/**
 * SHA-1 of the fork's self-signed certificate. Squirrel.Mac installs an update only if it satisfies the
 * running app's designated requirement. An ad hoc signature's requirement is that one build's hash, so no
 * update ever passes; this one names the certificate. Changing it means one manual reinstall per Mac.
 */
export const FORK_SIGNING_CERTIFICATE = "1D51B9A0F5186C760225CEB43B477608F6BAC19B";

export default async function sign(options: SignOptions): Promise<void> {
  const certificate = process.env.P12_BASE64;
  const certificatePassword = process.env.P12_PASSWORD;
  if (!certificate || !certificatePassword) {
    throw new Error(
      "A fork Mac build needs P12_BASE64 and P12_PASSWORD: see the build step in FORK.md.",
    );
  }
  const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-fork-sign-"));
  const keychain = NodePath.join(directory, "sign.keychain");
  const keychainPassword = NodeCrypto.randomBytes(24).toString("hex");
  const security = (...args: ReadonlyArray<string>) => execFile("/usr/bin/security", args);
  const codesign = (...args: ReadonlyArray<string>) =>
    execFile("/usr/bin/codesign", args, { maxBuffer: 64 * 1024 * 1024 });
  try {
    const p12 = NodePath.join(directory, "certificate.p12");
    await NodeFSP.writeFile(p12, Buffer.from(certificate, "base64"), { mode: 0o600 });
    await security("create-keychain", "-p", keychainPassword, keychain);
    await security("set-keychain-settings", keychain);
    await security("unlock-keychain", "-p", keychainPassword, keychain);
    await security(
      "import",
      p12,
      "-k",
      keychain,
      "-P",
      certificatePassword,
      "-T",
      "/usr/bin/codesign",
    );
    // Without this, codesign waits on a keychain prompt nobody sees.
    await security(
      "set-key-partition-list",
      "-S",
      "apple-tool:,apple:",
      "-s",
      "-k",
      keychainPassword,
      keychain,
    );
    await codesign(
      "--force",
      "--deep",
      "--preserve-metadata=entitlements,flags,runtime",
      "--keychain",
      keychain,
      "--sign",
      FORK_SIGNING_CERTIFICATE,
      options.app,
    );
    await codesign(
      "--verify",
      "--deep",
      "--strict",
      `-R=identifier "com.t3tools.t3code" and certificate leaf = H"${FORK_SIGNING_CERTIFICATE}"`,
      options.app,
    );
  } finally {
    await security("delete-keychain", keychain).catch(() => undefined);
    await NodeFSP.rm(directory, { recursive: true, force: true });
  }
}

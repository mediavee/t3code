import { describe, expect, it } from "vite-plus/test";

import {
  cliArchiveTarCommand,
  cliReleaseAssetUrl,
  cliReleaseChannelOf,
  cliReleaseDownloadBaseUrl,
  cliReleaseIndexPageUrl,
  cliReleaseRepositoryFor,
  desktopUpdateChannelOf,
  forkUpstreamUpdateRefusal,
  newestCliReleaseVersion,
  parseChecksums,
} from "./cliRelease.ts";
import { compareSemverVersions } from "./semver.ts";

describe("cliRelease", () => {
  it("keeps a fork build on the fork's releases and refuses an upstream release base", () => {
    const fork = "0.1.17-mediavee.20261218.6418";
    expect(forkUpstreamUpdateRefusal(fork, undefined)).toBeUndefined();
    expect(forkUpstreamUpdateRefusal(fork, "  ")).toBeUndefined();
    expect(forkUpstreamUpdateRefusal(fork, "https://mirror.example/t3code")).toBeUndefined();
    expect(
      forkUpstreamUpdateRefusal(fork, "https://github.com/mediavee/t3code/releases/download"),
    ).toBeUndefined();
    for (const upstream of [
      "https://github.com/pingdotgg/t3code/releases/download",
      "https://GitHub.com/PingDotGG/T3Code/releases/download/",
    ]) {
      expect(forkUpstreamUpdateRefusal(fork, upstream)).toContain("mediavee/t3code fork build");
    }
    expect(
      forkUpstreamUpdateRefusal("0.1.15", "https://github.com/pingdotgg/t3code/releases/download"),
    ).toBeUndefined();

    expect(cliReleaseRepositoryFor(fork)).toBe("mediavee/t3code");
    expect(cliReleaseRepositoryFor("0.1.17-nightly.20261218.3")).toBe("pingdotgg/t3code");
    expect(cliReleaseRepositoryFor(undefined)).toBe("pingdotgg/t3code");
    expect(cliReleaseDownloadBaseUrl(fork)).toBe(
      `https://github.com/mediavee/t3code/releases/download/v${fork}`,
    );
    expect(cliReleaseDownloadBaseUrl("0.1.17", " ")).toBe(
      "https://github.com/pingdotgg/t3code/releases/download/v0.1.17",
    );
    expect(cliReleaseAssetUrl("0.1.17", "SHA256SUMS")).toBe(
      "https://github.com/pingdotgg/t3code/releases/download/v0.1.17/SHA256SUMS",
    );
    expect(cliReleaseIndexPageUrl(2, 5, "mediavee/t3code")).toBe(
      "https://api.github.com/repos/mediavee/t3code/releases?per_page=5&page=2",
    );
  });

  it("puts fork builds on the Nightly track in release order", () => {
    expect(cliReleaseChannelOf("0.1.17-mediavee.20261218.6418")).toBe("nightly");
    expect(cliReleaseChannelOf("0.1.17-mediavee.20261218.6418.2")).toBe("nightly");
    expect(desktopUpdateChannelOf("0.1.17-mediavee.20261218.6418")).toBe("nightly");
    const ordered = [
      "0.1.17-mediavee.20261218.6418",
      "0.1.17-mediavee.20261218.6418.1",
      "0.1.17-mediavee.20261219.6420",
      "0.1.18-mediavee.20261102.1",
    ];
    for (let index = 1; index < ordered.length; index += 1) {
      expect(compareSemverVersions(ordered[index]!, ordered[index - 1]!)).toBe(1);
    }

    const releases = [
      { tag_name: "v0.1.18-nightly.20261219.7" },
      { tag_name: "v0.1.17-mediavee.20261219.6420" },
      { tag_name: "v0.1.17-mediavee.20261218.6418" },
    ];
    expect(newestCliReleaseVersion(releases, "nightly", { forkOnly: true })).toBe(
      "0.1.17-mediavee.20261219.6420",
    );
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("0.1.18-nightly.20261219.7");
    expect(
      newestCliReleaseVersion(releases.slice(1), "nightly", { forkOnly: false }),
    ).toBeUndefined();
  });

  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *t3-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("t3-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("t3-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "preview", { includeDrafts: true })).toBe(
      "1.2.4-preview.20260912.9",
    );
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });
});

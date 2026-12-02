// Syncs the plugin starts by itself, with the "Sync on startup" setting and
// the interval sync strategy. The scenarios don't call sync, they wait.
import {
  expectEqual,
  expectLocal,
  expectRemote,
  scenario,
} from "../lib/scenario";
import { Device } from "../lib/obsidian";
import { sleep, waitFor } from "../lib/vm";

// The scenarios use the shortest interval, a minute
const INTERVAL_MS = 60_000;

/**
 * Waits for a sync the plugin started to bring the file and to end.
 */
function waitForDownload(
  device: Device,
  filePath: string,
  content: string,
  timeoutMs = 60_000,
) {
  return waitFor(
    `a sync on ${device.label} to download ${filePath}`,
    async () =>
      (await device.read(filePath)) === content && !(await device.isSyncing()),
    timeoutMs,
    1000,
  );
}

export default [
  scenario({
    name: "syncs when Obsidian starts",
    tags: ["regression"],
    settings: { syncOnStartup: true },
    async run({ a, remote, obsidian, step }) {
      await step(
        "change the remote and the vault while Obsidian is closed",
        () =>
          obsidian.whileClosed(async () => {
            await remote.commit({ write: { "Remote.md": "from remote\n" } });
            await a.write("Local.md", "from local\n");
          }),
      );
      await step("wait for the startup sync", () =>
        waitForDownload(a, "Remote.md", "from remote\n"),
      );
      await expectLocal(a, { "Remote.md": "from remote\n" });
      await expectRemote(remote, { "Local.md": "from local\n" });
    },
  }),

  scenario({
    name: "syncs on interval",
    tags: ["regression"],
    settings: { syncStrategy: "interval", syncInterval: 1 },
    async run({ a, remote, step }) {
      // The local change goes first: once the remote one is downloaded, the
      // same or an earlier sync has uploaded it
      await a.recordNotices();
      await step("change the vault and the remote", async () => {
        await a.create("Local.md", "from local\n");
        await remote.commit({ write: { "Remote.md": "from remote\n" } });
      });
      // Up to two intervals: one may tick between the two changes
      await step("wait for the interval sync", () =>
        waitForDownload(
          a,
          "Remote.md",
          "from remote\n",
          2 * INTERVAL_MS + 30_000,
        ),
      );
      await expectRemote(remote, { "Local.md": "from local\n" });
      // Quiet: no progress, and a tick between the changes would show no
      // "Nothing to sync"
      const notices = await a.recordedNotices();
      expectEqual(
        notices.filter((n) => !n.startsWith("Sync successful")),
        [],
        "notices other than the summary",
      );
      expectEqual(
        notices.some((n) => n.includes("Received: downloaded Remote.md")),
        true,
        "a summary of the download was shown",
      );
    },
  }),

  scenario({
    name: "doesn't sync on interval before the first sync",
    tags: ["regression"],
    settings: { syncStrategy: "interval", syncInterval: 1 },
    firstSync: false,
    async run({ a, remote, step }) {
      await step("wait longer than the interval", () =>
        sleep(INTERVAL_MS + 15_000),
      );
      const log = await a.logTail(100);
      // Syncs log "Starting sync", first syncs "Starting first sync"
      if (log.some((line) => line.includes("Starting"))) {
        throw new Error(`The interval started a sync:\n${log.join("\n")}`);
      }
      await expectRemote(remote, { "README.md": "# E2E\n" });
    },
  }),
];

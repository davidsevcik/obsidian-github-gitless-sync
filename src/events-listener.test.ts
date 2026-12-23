import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
// The mock vault reads and writes a real folder
import { TFile, Vault } from "../mock-obsidian";
import EventsListener from "./events-listener";
import Logger from "./logger";
import { FileMetadata } from "./metadata-store";
import { DEFAULT_SETTINGS } from "./settings/settings";

let vaultDir: string;

beforeEach(() => {
  vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "events-listener-test-"));
});

afterEach(() => {
  fs.rmSync(vaultDir, { recursive: true, force: true });
});

describe("the status bar", () => {
  /// Starts a listener on a vault with a synced note, and records the state
  /// of the tracked files each time the status bar is updated
  const startListener = () => {
    const vault = new Vault(vaultDir);
    fs.writeFileSync(path.join(vaultDir, "note.md"), "edited");
    const files: Record<string, FileMetadata> = {
      "note.md": {
        path: "note.md",
        sha: "synced-sha",
        dirty: false,
        justDownloaded: false,
        lastModified: 0,
      },
    };
    const metadataStore = {
      data: { lastSync: 0, files },
      // Saving takes a while, the status bar must wait for it
      save: () => new Promise((resolve) => setTimeout(resolve, 5)),
    };
    const updates: Record<string, FileMetadata>[] = [];
    const plugin = {
      registerEvent: vi.fn(),
      updateStatusBarItem: () => {
        updates.push(JSON.parse(JSON.stringify(files)));
      },
    };
    new EventsListener(
      vault as any,
      metadataStore as any,
      DEFAULT_SETTINGS,
      new Logger(vault as any, false),
      { ignores: () => false } as any,
    ).start(plugin as any);
    return { vault, updates, plugin };
  };

  it("is updated after an edit is tracked", async () => {
    const { vault, updates } = startListener();
    await vault.trigger("modify", new TFile("note.md"));
    expect(updates).toHaveLength(1);
    expect(updates[0]["note.md"].dirty).toBe(true);
  });

  it("is updated after a new file is tracked", async () => {
    const { vault, updates } = startListener();
    fs.writeFileSync(path.join(vaultDir, "new.md"), "new");
    await vault.trigger("create", new TFile("new.md"));
    expect(updates).toHaveLength(1);
    expect(updates[0]["new.md"].dirty).toBe(true);
  });

  it("is updated after a deletion is tracked", async () => {
    const { vault, updates } = startListener();
    await vault.trigger("delete", new TFile("note.md"));
    expect(updates).toHaveLength(1);
    expect(updates[0]["note.md"].deleted).toBe(true);
  });

  it("is updated after a renamed file is tracked", async () => {
    const { vault, updates } = startListener();
    fs.renameSync(
      path.join(vaultDir, "note.md"),
      path.join(vaultDir, "renamed.md"),
    );
    await vault.trigger("rename", new TFile("renamed.md"), "note.md");
    expect(updates).toHaveLength(1);
    expect(updates[0]["renamed.md"].dirty).toBe(true);
    expect(updates[0]["note.md"].deleted).toBe(true);
  });
});

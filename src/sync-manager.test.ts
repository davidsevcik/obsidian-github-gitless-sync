import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
// The mock vault reads and writes a real folder
import { Vault } from "../mock-obsidian";
import SyncManager, {
  ConflictResolution,
  conflictActionsFor,
} from "./sync-manager";
import Logger from "./logger";
import {
  DEFAULT_SETTINGS,
  LEGACY_PLUGIN_ID,
  PLUGIN_ID,
} from "./settings/settings";
import { MANIFEST_FILE_NAME } from "./metadata-store";
import { NetworkError, NewTreeRequestItem } from "./github/client";
import { calculateBlobSHA } from "./utils";
import { BlobWriter, TextReader, ZipWriter } from "@zip.js/zip.js";

const MANIFEST = `.obsidian/${MANIFEST_FILE_NAME}`;

let vaultDir: string;

beforeEach(() => {
  vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "sync-manager-test-"));
});

afterEach(() => {
  fs.rmSync(vaultDir, { recursive: true, force: true });
});

/// A sync manager on a vault in a temporary folder, the GitHub client
/// records what would be uploaded instead
const createSyncManager = (
  localFiles: Record<string, string | Uint8Array>,
  // The remote blobs by SHA
  remoteBlobs: Record<string, string | Uint8Array> = {},
) => {
  const vault = new Vault(vaultDir);
  for (const [filePath, content] of Object.entries(localFiles)) {
    fs.writeFileSync(path.join(vaultDir, filePath), content);
  }
  const manager = new SyncManager(
    vault as any,
    { ...DEFAULT_SETTINGS, githubOwner: "o", githubRepo: "r" },
    async () => [],
    new Logger(vault as any, false),
  );
  const uploaded = {
    tree: [] as NewTreeRequestItem[],
    blobs: [] as string[],
  };
  const internals = manager as any;
  internals.client = {
    getBlob: vi.fn(async ({ sha }: { sha: string }) => ({
      content: Buffer.from(remoteBlobs[sha]).toString("base64"),
    })),
    createBlob: vi.fn(async ({ content }: { content: string }) => {
      uploaded.blobs.push(Buffer.from(content, "base64").toString());
      return { sha: `blob-${uploaded.blobs.length}` };
    }),
    createTree: vi.fn(
      async ({ tree }: { tree: { tree: NewTreeRequestItem[] } }) => {
        uploaded.tree = tree.tree;
        return "tree-sha";
      },
    ),
    createCommit: vi.fn(async () => "commit-sha"),
    updateBranchHead: vi.fn(async () => {}),
  };
  internals.metadataStore.data = {
    lastSync: 0,
    files: Object.fromEntries(
      Object.keys(localFiles).map((filePath) => [
        filePath,
        {
          path: filePath,
          sha: "old-sha",
          dirty: true,
          justDownloaded: false,
          lastModified: 0,
        },
      ]),
    ),
  };
  internals.metadataStore.save = async () => {};
  return { manager, uploaded, metadata: () => internals.metadataStore.data };
};

const treeFile = (filePath: string, content: string): NewTreeRequestItem => ({
  path: filePath,
  mode: "100644",
  type: "blob",
  content,
});

const commit = async (
  manager: SyncManager,
  files: Record<string, string>,
  resolutions: ConflictResolution[],
) => {
  const treeFiles: Record<string, NewTreeRequestItem> = {
    [MANIFEST]: { path: MANIFEST, mode: "100644", type: "blob", sha: "x" },
  };
  for (const [filePath, content] of Object.entries(files)) {
    treeFiles[filePath] = treeFile(filePath, content);
  }
  await manager.commitSync(
    treeFiles,
    "base-tree",
    { added: [], updated: Object.keys(files), deleted: [] },
    resolutions,
  );
};

describe("uploadContent", () => {
  it("uploads an empty conflict resolution, not the local file", async () => {
    const { manager } = createSyncManager({ "note.md": "draft" });
    expect(
      await manager.uploadContent("note.md", [
        { filePath: "note.md", content: "" },
      ]),
    ).toBe("");
  });

  it("uploads the local file if there was no conflict", async () => {
    const { manager } = createSyncManager({ "note.md": "draft" });
    expect(await manager.uploadContent("note.md", [])).toBe("draft");
  });
});

describe("commitSync", () => {
  it("tracks the SHA of an empty conflict resolution", async () => {
    const { manager, metadata } = createSyncManager({ "note.md": "draft" });
    await commit(manager, { "note.md": "" }, [
      { filePath: "note.md", content: "" },
    ]);
    expect(metadata().files["note.md"].sha).toBe(
      await calculateBlobSHA(new Uint8Array()),
    );
    expect(fs.readFileSync(path.join(vaultDir, "note.md"), "utf8")).toBe("");
  });

  it("uploads the resolution of a non-text file, not the local file", async () => {
    const { manager, uploaded } = createSyncManager({
      "diagram.svg": "<svg>local</svg>",
    });
    await commit(manager, { "diagram.svg": "<svg>remote</svg>" }, [
      { filePath: "diagram.svg", content: "<svg>remote</svg>" },
    ]);
    expect(uploaded.blobs).toEqual(["<svg>remote</svg>"]);
    expect(uploaded.tree.find((f) => f.path === "diagram.svg")?.sha).toBe(
      "blob-1",
    );
    expect(fs.readFileSync(path.join(vaultDir, "diagram.svg"), "utf8")).toBe(
      "<svg>remote</svg>",
    );
  });

  it("uploads the local content of a non-text file without conflicts", async () => {
    const { manager, uploaded } = createSyncManager({
      "diagram.svg": "<svg>local</svg>",
    });
    await commit(manager, { "diagram.svg": "<svg>local</svg>" }, []);
    expect(uploaded.blobs).toEqual(["<svg>local</svg>"]);
  });
});

describe("loadConflictFile", () => {
  const png = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0,
  ]);

  it("loads both versions of a text file", async () => {
    const { manager } = createSyncManager(
      { "drawing.svg": "<svg>local</svg>" },
      { "remote-sha": "<svg>remote</svg>" },
    );
    expect(await manager.loadConflictFile("drawing.svg", "remote-sha")).toEqual(
      {
        filePath: "drawing.svg",
        remoteContent: "<svg>remote</svg>",
        localContent: "<svg>local</svg>",
        binary: false,
      },
    );
  });

  it("doesn't decode a binary file", async () => {
    const { manager } = createSyncManager(
      { "image.png": png },
      { "remote-sha": png.slice(0, 9) },
    );
    const file = await manager.loadConflictFile("image.png", "remote-sha");
    expect(file).toMatchObject({
      filePath: "image.png",
      remoteContent: "",
      localContent: "",
      binary: true,
    });
    // Kept to preview them
    expect(new Uint8Array(file.remoteBytes!)).toEqual(png.slice(0, 9));
    expect(new Uint8Array(file.localBytes!)).toEqual(png);
  });

  it("can't merge a file that is binary on one side only", async () => {
    const { manager } = createSyncManager(
      { "notes.md": "text" },
      { "remote-sha": png },
    );
    expect(
      (await manager.loadConflictFile("notes.md", "remote-sha")).binary,
    ).toBe(true);
  });
});

describe("syncing with a remote", () => {
  const sha = (content: string) =>
    calculateBlobSHA(new TextEncoder().encode(content));

  /// A device in sync with the remote, apart from the given differences
  const createSyncedDevice = async ({
    synced,
    local = synced,
    remote = synced,
    // The files the remote manifest knows about
    manifest = remote,
  }: {
    synced: Record<string, string>;
    local?: Record<string, string>;
    remote?: Record<string, string>;
    manifest?: Record<string, string>;
  }) => {
    const track = async (files: Record<string, string>, lastModified: number) =>
      Object.fromEntries(
        await Promise.all(
          Object.entries(files).map(async ([filePath, content]) => [
            filePath,
            {
              path: filePath,
              sha: await sha(content),
              dirty: false,
              justDownloaded: false,
              lastModified,
            },
          ]),
        ),
      );
    const blobs: Record<string, string> = {
      "manifest-sha": JSON.stringify({
        lastSync: 1,
        files: await track(manifest, 2),
      }),
    };
    const tree: Record<string, unknown> = {
      [MANIFEST]: { path: MANIFEST, sha: "manifest-sha" },
    };
    for (const [filePath, content] of Object.entries(remote)) {
      blobs[await sha(content)] = content;
      tree[filePath] = { path: filePath, sha: await sha(content) };
    }
    const device = createSyncManager(local, blobs);
    const { client } = device.manager as any;
    client.getRepoContent = vi.fn(async () => ({
      files: tree,
      sha: "tree-sha",
      headSha: "head-sha",
    }));
    device.metadata().files = await track(synced, 1);
    device.metadata().syncedWith = "o/r@main";
    return {
      ...device,
      client,
      sync: () => (device.manager as any).syncImpl() as Promise<string>,
      read: (filePath: string) =>
        fs.readFileSync(path.join(vaultDir, filePath), "utf8"),
    };
  };

  it("doesn't commit when it only downloads", async () => {
    const { client, metadata, read, sync } = await createSyncedDevice({
      synced: { "note.md": "old" },
      remote: { "note.md": "new", "other.md": "other" },
    });
    expect(await sync()).toContain("Received: 2 downloaded");
    expect(read("note.md")).toBe("new");
    expect(read("other.md")).toBe("other");
    expect(client.createCommit).not.toHaveBeenCalled();
    expect(metadata().lastSync).toBeGreaterThan(0);
    // The next sync has nothing to do
    expect(await sync()).toBe("Nothing to sync");
  });

  it("commits what it uploads", async () => {
    const { client, sync, uploaded } = await createSyncedDevice({
      synced: { "note.md": "old" },
      local: { "note.md": "new" },
    });
    await sync();
    expect(client.createCommit).toHaveBeenCalledOnce();
    expect(uploaded.tree.map((file) => file.path)).toContain("note.md");
  });

  it("commits the manifest if it misses changes made outside of the plugin", async () => {
    const { client, sync, uploaded } = await createSyncedDevice({
      synced: { "note.md": "old" },
      remote: { "note.md": "old", "git.md": "from git" },
      manifest: { "note.md": "old" },
    });
    await sync();
    expect(client.createCommit).toHaveBeenCalledOnce();
    expect(uploaded.tree.map((file) => file.path)).toEqual([MANIFEST]);
    expect(
      Object.keys(JSON.parse(uploaded.tree[0].content!).files),
    ).toContain("git.md");
  });

  it.each([
    PLUGIN_ID,
    LEGACY_PLUGIN_ID,
  ])("removes the settings of %s from the remote even if it only downloads", async (id) => {
    const settings = `.obsidian/plugins/${id}/data.json`;
    const { client, sync, uploaded } = await createSyncedDevice({
      synced: { "note.md": "old" },
      remote: { "note.md": "new", [settings]: "{}" },
    });
    await sync();
    expect(client.createCommit).toHaveBeenCalledOnce();
    expect(uploaded.tree.find((file) => file.path === settings)?.sha).toBe(
      null,
    );
    expect(fs.existsSync(path.join(vaultDir, settings))).toBe(false);
  });

  it("clears the dirty flag of the files it uploads", async () => {
    const { metadata, sync } = await createSyncedDevice({
      synced: { "note.md": "old", "undone.md": "same" },
      local: { "note.md": "new", "undone.md": "same" },
    });
    metadata().files["note.md"].dirty = true;
    // Edited, then edited back
    metadata().files["undone.md"].dirty = true;
    await sync();
    expect(metadata().files["note.md"].dirty).toBe(false);
    expect(metadata().files["undone.md"].dirty).toBe(false);
  });

  it("keeps the dirty flag of a file edited while it's uploaded", async () => {
    const { client, metadata, sync } = await createSyncedDevice({
      synced: { "note.md": "old" },
      local: { "note.md": "new" },
    });
    client.updateBranchHead = vi.fn(async () => {
      // What the events listener does
      metadata().files["note.md"].lastModified = Date.now();
      metadata().files["note.md"].dirty = true;
    });
    metadata().files["note.md"].dirty = true;
    await sync();
    expect(metadata().files["note.md"].dirty).toBe(true);
  });

  it("doesn't lose an edit made while other files are downloaded", async () => {
    const { client, manager, metadata, read, sync, uploaded } =
      await createSyncedDevice({
        synced: { "note.md": "old", "other.md": "old" },
        local: { "note.md": "new", "other.md": "old" },
        remote: { "note.md": "old", "other.md": "changed" },
      });
    const { getBlob } = client;
    client.getBlob = vi.fn(async (request: { sha: string }) => {
      if (request.sha === (await sha("changed"))) {
        // The content to upload has already been read. This is what
        // the editor and the events listener do.
        fs.writeFileSync(path.join(vaultDir, "note.md"), "newer");
        metadata().files["note.md"].lastModified = Date.now();
        metadata().files["note.md"].dirty = true;
      }
      return await getBlob(request);
    });
    await sync();
    expect(uploaded.tree.find((file) => file.path === "note.md")?.content).toBe(
      "new",
    );
    expect(metadata().files["note.md"].sha).toBe(await sha("new"));
    expect(metadata().files["note.md"].dirty).toBe(true);

    // The next sync uploads the edit instead of overwriting it
    const manifest = uploaded.tree.find((file) => file.path === MANIFEST)!;
    client.getBlob = vi.fn(async () => ({
      content: Buffer.from(manifest.content!).toString("base64"),
    }));
    const { files } = await client.getRepoContent();
    files["note.md"].sha = await sha("new");
    await (manager as any).syncImpl();
    expect(read("note.md")).toBe("newer");
    expect(uploaded.tree.find((file) => file.path === "note.md")?.content).toBe(
      "newer",
    );
    expect(metadata().files["note.md"].dirty).toBe(false);
  });

  it("tracks the empty files it uploads", async () => {
    const { metadata, sync, uploaded } = await createSyncedDevice({
      synced: { "note.md": "old", "image.png": "old" },
      local: { "note.md": "", "image.png": "" },
    });
    for (const filePath of ["note.md", "image.png"]) {
      metadata().files[filePath].dirty = true;
    }
    await sync();
    for (const filePath of ["note.md", "image.png"]) {
      expect(
        uploaded.tree.find((file) => file.path === filePath)?.content,
      ).toBe("");
      expect(metadata().files[filePath].sha).toBe(await sha(""));
      expect(metadata().files[filePath].dirty).toBe(false);
    }
    expect(uploaded.blobs).toEqual([]);
  });

  it("tracks the local SHA of a text file that is not valid UTF-8", async () => {
    const { metadata, sync } = await createSyncedDevice({
      synced: { "note.md": "old" },
    });
    const latin1 = Buffer.from("caf\xe9", "latin1");
    fs.writeFileSync(path.join(vaultDir, "note.md"), latin1);
    metadata().files["note.md"].dirty = true;
    await sync();
    expect(metadata().files["note.md"].sha).toBe(await calculateBlobSHA(latin1));
    expect(metadata().files["note.md"].dirty).toBe(false);
  });

  it("keeps the dirty flag if the sync fails", async () => {
    const { client, metadata, sync } = await createSyncedDevice({
      synced: { "note.md": "old" },
      local: { "note.md": "new" },
    });
    client.updateBranchHead = vi.fn(async () => {
      throw new Error("The branch moved");
    });
    metadata().files["note.md"].dirty = true;
    await expect(sync()).rejects.toThrow("The branch moved");
    expect(metadata().files["note.md"].dirty).toBe(true);
  });

  it("extracts one file at a time in the first sync", async () => {
    const names = ["a.md", "b.md", "Folder/c.md"];
    const zip = new ZipWriter(new BlobWriter());
    for (const name of names) {
      await zip.add(`o-r-sha/${name}`, new TextReader(`content of ${name}`));
    }
    const archive = await (await zip.close()).arrayBuffer();

    const { manager, metadata } = createSyncManager({});
    const internals = manager as any;
    internals.client.downloadRepositoryArchive = vi.fn(async () => archive);
    let writing = 0;
    let mostWriting = 0;
    const { adapter } = internals.vault;
    Object.defineProperty(internals.vault, "adapter", {
      value: {
        ...adapter,
        writeBinary: async (filePath: string, data: ArrayBuffer) => {
          writing++;
          mostWriting = Math.max(mostWriting, writing);
          await new Promise((resolve) => setTimeout(resolve, 5));
          await adapter.writeBinary(filePath, data);
          writing--;
        },
      },
    });

    const tree = Object.fromEntries(
      [...names, MANIFEST].map((name) => [name, { path: name, sha: name }]),
    );
    await internals.firstSyncFromRemote(tree, "tree-sha");
    expect(mostWriting).toBe(1);
    for (const name of names) {
      expect(fs.readFileSync(path.join(vaultDir, name), "utf8")).toBe(
        `content of ${name}`,
      );
      expect(metadata().files[name].sha).toBe(name);
    }
  });
});

describe("conflictActionsFor", () => {
  it("uploads merged files and writes them after the sync", () => {
    expect(
      conflictActionsFor([{ filePath: "note.md", content: "merged" }]),
    ).toEqual({
      actions: [{ type: "upload", filePath: "note.md" }],
      resolutions: [{ filePath: "note.md", content: "merged" }],
    });
  });

  it("replaces the other version of a file kept whole", () => {
    expect(
      conflictActionsFor([
        { filePath: "remote.png", keep: "remote" },
        { filePath: "local.png", keep: "local" },
      ]),
    ).toEqual({
      actions: [
        { type: "download", filePath: "remote.png" },
        { type: "upload", filePath: "local.png" },
      ],
      resolutions: [],
    });
  });
});

describe("sync", () => {
  // The mock notices only log their text
  const notices = () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    return () =>
      log.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith("NOTICE: "))
        .map((line) => line.slice("NOTICE: ".length));
  };

  const syncWith = async (
    result: () => Promise<string>,
    options: { quiet?: boolean },
  ) => {
    const { manager } = createSyncManager({});
    (manager as any).syncImpl = vi.fn(result);
    const shown = notices();
    await manager.sync(options);
    return shown();
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows the progress and the summary", async () => {
    expect(await syncWith(async () => "Nothing to sync", {})).toEqual([
      "Syncing...",
      "Nothing to sync",
    ]);
  });

  it("shows only the summary of changes when quiet", async () => {
    const summary = "Sync successful\nReceived: downloaded note.md";
    expect(await syncWith(async () => summary, { quiet: true })).toEqual([
      summary,
    ]);
  });

  it("shows nothing when quiet and there's nothing to sync", async () => {
    expect(
      await syncWith(async () => "Nothing to sync", { quiet: true }),
    ).toEqual([]);
  });

  it("doesn't show not reaching GitHub when quiet", async () => {
    const offline = async (): Promise<string> => {
      throw new NetworkError("net::ERR_INTERNET_DISCONNECTED");
    };
    expect(await syncWith(offline, { quiet: true })).toEqual([]);
    expect(await syncWith(offline, {})).toEqual([
      "Syncing...",
      "Error syncing. Error: net::ERR_INTERNET_DISCONNECTED",
    ]);
  });

  it("shows other errors when quiet", async () => {
    const failing = async (): Promise<string> => {
      throw new Error("Remote manifest is missing");
    };
    expect(await syncWith(failing, { quiet: true })).toEqual([
      "Error syncing. Error: Remote manifest is missing",
    ]);
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Vault } from "../mock-obsidian";
import GitIgnore from "./gitignore";
import { isLegacyPluginEnabled, loadLegacySettings } from "./legacy-plugin";
import { LEGACY_PLUGIN_ID, PLUGIN_ID } from "./settings/settings";

const LEGACY_SETTINGS = `.obsidian/plugins/${LEGACY_PLUGIN_ID}/data.json`;

let vaultDir: string;

beforeEach(() => {
  vaultDir = fs.mkdtempSync(path.join(os.tmpdir(), "legacy-plugin-test-"));
});

afterEach(() => {
  fs.rmSync(vaultDir, { recursive: true, force: true });
});

describe("plugin ID", () => {
  it("is the one in the manifest", () => {
    const manifest = path.join(__dirname, "../manifest.json");
    expect(PLUGIN_ID).toBe(JSON.parse(fs.readFileSync(manifest, "utf8")).id);
  });
});

describe("isLegacyPluginEnabled", () => {
  const appWith = (enabled: string[], installed: string[]) =>
    ({
      plugins: {
        enabledPlugins: new Set(enabled),
        manifests: Object.fromEntries(installed.map((id) => [id, { id }])),
      },
    }) as any;

  it("tells if it's enabled", () => {
    const both = [PLUGIN_ID, LEGACY_PLUGIN_ID];
    expect(isLegacyPluginEnabled(appWith(both, both))).toBe(true);
    expect(isLegacyPluginEnabled(appWith([PLUGIN_ID], both))).toBe(false);
  });

  it("ignores it if it's not installed", () => {
    expect(
      isLegacyPluginEnabled(
        appWith([PLUGIN_ID, LEGACY_PLUGIN_ID], [PLUGIN_ID]),
      ),
    ).toBe(false);
  });

  it("doesn't fail without the private API", () => {
    expect(isLegacyPluginEnabled({} as any)).toBe(false);
  });
});

describe("loadLegacySettings", () => {
  const load = async (content?: string) => {
    const vault = new Vault(vaultDir);
    if (content !== undefined) {
      await vault.adapter.write(LEGACY_SETTINGS, content);
    }
    return await loadLegacySettings(vault as any);
  };

  it("loads the settings", async () => {
    expect(await load('{"githubOwner":"o","firstSync":false}')).toEqual({
      githubOwner: "o",
      firstSync: false,
    });
  });

  it("loads nothing if there are none or they're not valid", async () => {
    expect(await load()).toBe(null);
    expect(await load("{")).toBe(null);
  });
});

describe("plugin settings", () => {
  it("are never synced, with the old ID too", () => {
    const gitignore = new GitIgnore(new Vault(vaultDir) as any);
    // Not even if the user asks for it
    gitignore.setRules("!data.json");
    for (const id of [PLUGIN_ID, LEGACY_PLUGIN_ID]) {
      expect(gitignore.ignores(`.obsidian/plugins/${id}/data.json`)).toBe(true);
      expect(gitignore.ignores(`.obsidian/plugins/${id}/main.js`)).toBe(false);
    }
  });
});

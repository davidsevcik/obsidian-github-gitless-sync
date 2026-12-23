import { App, Vault } from "obsidian";
import { GitHubSyncSettings, LEGACY_PLUGIN_ID } from "./settings/settings";

/**
 * This plugin used to have the ID of the original plugin, GitHub Gitless Sync.
 * Obsidian sees the versions with that ID as another plugin, and they use the
 * same metadata file, so the two must never sync the same vault together.
 */

// The list of plugins is not in the public API
interface AppWithPlugins {
  plugins?: {
    enabledPlugins?: Set<string>;
    manifests?: { [id: string]: unknown };
  };
}

/**
 * Returns true if the plugin with the old ID is installed and enabled.
 */
export function isLegacyPluginEnabled(app: App): boolean {
  const { plugins } = app as unknown as AppWithPlugins;
  return (
    plugins?.enabledPlugins?.has(LEGACY_PLUGIN_ID) === true &&
    // With config sync a device can have it in the list without its files
    plugins.manifests?.[LEGACY_PLUGIN_ID] !== undefined
  );
}

/**
 * Loads the settings saved by the plugin with the old ID, null if there are none.
 */
export async function loadLegacySettings(
  vault: Vault,
): Promise<Partial<GitHubSyncSettings> | null> {
  const filePath = `${vault.configDir}/plugins/${LEGACY_PLUGIN_ID}/data.json`;
  if (!(await vault.adapter.exists(filePath))) {
    return null;
  }
  try {
    return JSON.parse(await vault.adapter.read(filePath));
  } catch {
    // Not valid, the user must configure the plugin again
    return null;
  }
}

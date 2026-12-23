// Must be the same as the id in manifest.json
export const PLUGIN_ID = "github-api-sync" as const;
// The ID this plugin had up to version 1.1.4, it's the one of the original plugin
export const LEGACY_PLUGIN_ID = "github-gitless-sync" as const;

export interface GitHubSyncSettings {
  firstSync: boolean;
  githubToken: string;
  githubOwner: string;
  githubRepo: string;
  githubBranch: string;
  // Name used to identify this device in sync commits.
  // If empty the platform name is used.
  deviceName: string;
  syncStrategy: "manual" | "interval";
  syncInterval: number;
  syncOnStartup: boolean;
  syncConfigDir: boolean;
  conflictHandling: "overwriteLocal" | "ask" | "overwriteRemote";
  conflictViewMode: "default" | "unified" | "split";
  showStatusBarItem: boolean;
  showSyncRibbonButton: boolean;
  showConflictsRibbonButton: boolean;
  enableLogging: boolean;
}

// Above this many minutes the interval in milliseconds overflows the 32 bits
// timers take, and they fire right away
const MAX_SYNC_INTERVAL = Math.floor(2 ** 31 / (60 * 1000)) - 1;

/**
 * The sync interval in minutes to use for a value the user entered. An
 * invalid one would sync nonstop.
 */
export function validSyncInterval(minutes: number): number {
  if (!Number.isFinite(minutes) || minutes < 1) {
    return 1;
  }
  return Math.min(Math.floor(minutes), MAX_SYNC_INTERVAL);
}

export const DEFAULT_SETTINGS: GitHubSyncSettings = {
  firstSync: true,
  githubToken: "",
  githubOwner: "",
  githubRepo: "",
  githubBranch: "main",
  deviceName: "",
  syncStrategy: "manual",
  syncInterval: 1,
  syncOnStartup: false,
  syncConfigDir: false,
  conflictHandling: "ask",
  conflictViewMode: "default",
  showStatusBarItem: true,
  showSyncRibbonButton: true,
  showConflictsRibbonButton: true,
  enableLogging: false,
};

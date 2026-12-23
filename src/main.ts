import {
  EventRef,
  Plugin,
  WorkspaceLeaf,
  normalizePath,
  Notice,
} from "obsidian";
import {
  GitHubSyncSettings,
  DEFAULT_SETTINGS,
  validSyncInterval,
} from "./settings/settings";
import GitHubSyncSettingsTab from "./settings/tab";
import SyncManager, { ConflictChoice, ConflictFile } from "./sync-manager";
import Logger from "./logger";
import { isLegacyPluginEnabled, loadLegacySettings } from "./legacy-plugin";
import {
  ConflictsResolutionView,
  CONFLICTS_RESOLUTION_VIEW_TYPE,
} from "./views/conflicts-resolution/view";

export default class GitHubSyncPlugin extends Plugin {
  settings: GitHubSyncSettings;
  syncManager: SyncManager;
  logger: Logger;

  statusBarItem: HTMLElement | null = null;
  syncRibbonIcon: HTMLElement | null = null;
  conflictsRibbonIcon: HTMLElement | null = null;

  activeLeafChangeListener: EventRef | null = null;

  // Called in ConflictResolutionView when the user solves all the conflicts.
  // This is initialized every time we open the view to set new conflicts so
  // we can notify the SyncManager that everything has been resolved and the sync
  // process can continue on.
  conflictsResolver: ((choices: ConflictChoice[]) => void) | null =
    null;

  // We keep track of the sync conflicts in here too in case the
  // conflicts view must be rebuilt, or the user closes the view
  // and it gets destroyed.
  // By keeping them here we can recreate it easily.
  private conflicts: ConflictFile[] = [];

  private syncIntervalId: number | null = null;
  // When the last sync started. Timers don't run while the app is in the
  // background on mobile, so when it comes back we use it to sync if the
  // interval passed in the meantime.
  private lastSyncStart = Date.now();

  isConfigured(): boolean {
    return (
      this.settings.githubToken !== "" &&
      this.settings.githubOwner !== "" &&
      this.settings.githubRepo !== "" &&
      this.settings.githubBranch !== ""
    );
  }

  async onUserEnable() {
    // There are no settings if onload stopped because of the old plugin
    if (this.settings && !this.isConfigured()) {
      new Notice("Go to settings to configure syncing");
    }
  }

  getConflictsView(): ConflictsResolutionView | null {
    const leaves = this.app.workspace.getLeavesOfType(
      CONFLICTS_RESOLUTION_VIEW_TYPE,
    );
    if (leaves.length === 0) {
      return null;
    }
    return leaves[0].view as ConflictsResolutionView;
  }

  async activateView() {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = null;
    const leaves = workspace.getLeavesOfType(CONFLICTS_RESOLUTION_VIEW_TYPE);
    if (leaves.length > 0) {
      leaf = leaves[0];
    } else {
      leaf = workspace.getLeaf(false)!;
      await leaf.setViewState({
        type: CONFLICTS_RESOLUTION_VIEW_TYPE,
        active: true,
      });
    }
    workspace.revealLeaf(leaf);
  }

  async onload() {
    if (isLegacyPluginEnabled(this.app)) {
      // Stop before saving our settings too. The old plugin doesn't know they
      // contain the token, it would sync them with the other configs.
      new Notice(
        "GitHub API Sync replaces GitHub Gitless Sync. Disable GitHub Gitless Sync, then turn GitHub API Sync off and on again to take over its settings.",
        0,
      );
      return;
    }
    await this.loadSettings();

    this.logger = new Logger(this.app.vault, this.settings.enableLogging);
    this.logger.init();

    this.registerView(
      CONFLICTS_RESOLUTION_VIEW_TYPE,
      (leaf) => new ConflictsResolutionView(leaf, this, this.conflicts),
    );

    this.addSettingTab(new GitHubSyncSettingsTab(this.app, this));

    this.syncManager = new SyncManager(
      this.app.vault,
      this.settings,
      this.onConflicts.bind(this),
      this.logger,
    );
    await this.syncManager.loadMetadata();

    this.updateSyncInterval();
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible") {
        this.syncIfDue();
      }
    });

    this.app.workspace.onLayoutReady(async () => {
      // Create the events handling only after tha layout is ready to avoid
      // getting spammed with create events.
      // See the official Obsidian docs:
      // https://docs.obsidian.md/Reference/TypeScript+API/Vault/on('create')
      this.syncManager.startEventsListener(this);

      // Load the ribbons after layout is ready so they're shown after the core
      // buttons
      if (this.settings.showStatusBarItem) {
        this.showStatusBarItem();
      }

      if (this.settings.showConflictsRibbonButton) {
        this.showConflictsRibbonIcon();
      }

      if (this.settings.showSyncRibbonButton) {
        this.showSyncRibbonIcon();
      }

      // This also runs when the plugin is enabled or updated while Obsidian
      // is open, it's a start of the plugin too
      if (this.settings.syncOnStartup) {
        // Not awaited, the sync can take a while and may wait for the user
        // to resolve conflicts
        this.autoSync();
      }
    });

    this.addCommand({
      id: "sync-files",
      name: "Sync with GitHub",
      repeatable: false,
      icon: "refresh-cw",
      callback: () => this.sync(),
    });

    this.addCommand({
      id: "merge",
      name: "Open sync conflicts view",
      repeatable: false,
      icon: "refresh-cw",
      callback: this.openConflictsView.bind(this),
    });
  }

  /**
   * @param quiet See SyncManager.sync, it doesn't apply to the first sync
   */
  async sync({ quiet = false } = {}) {
    if (!this.isConfigured()) {
      new Notice("Sync plugin not configured");
      return;
    }
    this.lastSyncStart = Date.now();
    if (this.settings.firstSync) {
      const notice = new Notice("Syncing...");
      try {
        const summary = await this.syncManager.firstSync();
        if (summary === undefined) {
          // A first sync is already in progress, it will notify when done
          notice.hide();
          return;
        }
        this.settings.firstSync = false;
        this.saveSettings();
        // Shown only if sync doesn't fail
        new Notice(summary, 5000);
        if (this.settings.syncConfigDir) {
          // Obsidian doesn't pick up config changes on disk while running.
          // Not automatically dismissed so the user sees it.
          new Notice("Configs synced, restart Obsidian to apply them", 0);
        }
      } catch (err) {
        // Show the error to the user, it's not automatically dismissed to make sure
        // the user sees it.
        new Notice(`Error syncing. ${err}`);
      }
      notice.hide();
    } else {
      await this.syncManager.sync({ quiet });
    }
    this.updateStatusBarItem();
  }

  /**
   * Syncs the plugin starts by itself, on startup and on interval.
   * @param quiet See SyncManager.sync
   */
  async autoSync({ quiet = false } = {}) {
    // The first sync decides whether the local files or the remote ones are
    // kept, the user must start it. Without settings there's nothing to sync
    // with, and a notice every time would only be noise.
    if (!this.isConfigured() || this.settings.firstSync) {
      return;
    }
    await this.sync({ quiet });
  }

  async onunload() {
    this.stopSyncInterval();
  }

  showStatusBarItem() {
    if (this.statusBarItem) {
      return;
    }
    this.statusBarItem = this.addStatusBarItem();

    if (!this.activeLeafChangeListener) {
      this.activeLeafChangeListener = this.app.workspace.on(
        "active-leaf-change",
        () => this.updateStatusBarItem(),
      );
    }
    // Changes to the files update it too, see EventsListener.start
    this.updateStatusBarItem();
  }

  hideStatusBarItem() {
    this.statusBarItem?.remove();
    this.statusBarItem = null;
  }

  updateStatusBarItem() {
    if (!this.statusBarItem) {
      return;
    }
    const activeFile = this.app.workspace.getActiveFile();
    if (!activeFile) {
      return;
    }

    let state = "Unknown";
    const fileData = this.syncManager.getFileMetadata(activeFile.path);
    if (!fileData) {
      state = "Untracked";
    } else if (fileData.dirty) {
      state = "Outdated";
    } else if (!fileData.dirty) {
      state = "Up to date";
    }

    this.statusBarItem.setText(`GitHub: ${state}`);
  }

  showSyncRibbonIcon() {
    if (this.syncRibbonIcon) {
      return;
    }
    this.syncRibbonIcon = this.addRibbonIcon(
      "refresh-cw",
      "Sync with GitHub",
      () => this.sync(),
    );
  }

  hideSyncRibbonIcon() {
    this.syncRibbonIcon?.remove();
    this.syncRibbonIcon = null;
  }

  showConflictsRibbonIcon() {
    if (this.conflictsRibbonIcon) {
      return;
    }
    this.conflictsRibbonIcon = this.addRibbonIcon(
      "merge",
      "Open sync conflicts view",
      this.openConflictsView.bind(this),
    );
  }

  hideConflictsRibbonIcon() {
    this.conflictsRibbonIcon?.remove();
    this.conflictsRibbonIcon = null;
  }

  async openConflictsView() {
    await this.activateView();
    this.getConflictsView()?.setConflictFiles(this.conflicts);
  }

  async onConflicts(conflicts: ConflictFile[]): Promise<ConflictChoice[]> {
    this.conflicts = conflicts;
    return await new Promise(async (resolve) => {
      this.conflictsResolver = resolve;
      await this.activateView();
      this.getConflictsView()?.setConflictFiles(conflicts);
    });
  }

  async loadSettings() {
    const saved = await this.loadData();
    const legacy = saved ? null : await loadLegacySettings(this.app.vault);
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved ?? legacy);
    if (legacy) {
      await this.saveSettings();
      new Notice(
        "GitHub API Sync took over the settings of GitHub Gitless Sync, you can uninstall that now.",
        0,
      );
    }
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  syncIntervalMs(): number {
    return validSyncInterval(this.settings.syncInterval) * 60 * 1000;
  }

  /**
   * Starts, restarts or stops the interval to match the sync strategy and
   * interval in the settings. Call it when they change.
   */
  updateSyncInterval() {
    this.stopSyncInterval();
    if (this.settings.syncStrategy !== "interval") {
      return;
    }
    // Not awaited, a sync may wait for the user to resolve conflicts. One
    // starting while another runs does nothing. Quiet, as it may sync every
    // minute.
    this.syncIntervalId = window.setInterval(
      () => this.autoSync({ quiet: true }),
      this.syncIntervalMs(),
    );
  }

  stopSyncInterval() {
    if (this.syncIntervalId !== null) {
      window.clearInterval(this.syncIntervalId);
      this.syncIntervalId = null;
    }
  }

  /**
   * Syncs if the interval passed since the last sync. The app doesn't run
   * timers while it's in the background on mobile, this catches up when it
   * comes back.
   */
  syncIfDue() {
    if (this.settings.syncStrategy !== "interval") {
      return;
    }
    if (Date.now() - this.lastSyncStart < this.syncIntervalMs()) {
      return;
    }
    // Restarted so the interval doesn't fire right after this sync
    this.updateSyncInterval();
    // Not awaited and quiet, like the interval
    this.autoSync({ quiet: true });
  }

  async reset() {
    this.stopSyncInterval();
    // The sync manager and the client share the settings object, it must be
    // changed in place
    Object.assign(this.settings, DEFAULT_SETTINGS);
    await this.saveSettings();
    await this.syncManager.resetMetadata();
  }
}

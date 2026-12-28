// asbplayer v1.23+ exposes this port to other extensions. Approval belongs to
// asbplayer and is persisted there for this extension's ID.
const chromeAsbplayerId = "hkledmpjpaehamkiehglnbelcpdflcab";
const firefoxAsbplayerId = "{e4b27483-2e73-4762-b2ec-8d988a143a40}";
const firefoxAndroidAsbplayerId = "{49de9206-c73e-4829-be4d-bda770d7f4b5}";
const requestTimeoutMs = 10000;

export function getAsbplayerIconUrl(): string | undefined {
  if (chrome.runtime.getURL("").startsWith("moz-extension:")) return undefined;
  // asbplayer exposes this image to websites; a missing icon leaves the text intact.
  return `chrome-extension://${chromeAsbplayerId}/icon/image.png`;
}

type PendingApproval = {
  extensionId: string;
  expectedUrl: string;
  approvalTabId?: number;
  opening?: Promise<{ opened: boolean; error?: string }>;
};
const pendingApprovals = new Map<number, PendingApproval>();

/** Open asbplayer's approval UI in a tab; Chrome cannot open another action's bubble. */
export async function openAsbplayerApproval(
  tabId: number,
): Promise<{ opened: boolean; error?: string }> {
  const pending = pendingApprovals.get(tabId);
  if (!pending) return { opened: false, error: "The approval request is no longer pending. Retry loading subtitles." };
  if (chrome.runtime.getURL("").startsWith("moz-extension:")) {
    return { opened: false, error: "Open asbplayer from the Firefox toolbar to approve the connection." };
  }
  if (pending.opening) return pending.opening;

  const opening = (async () => {
    try {
      const episode = await chrome.tabs.get(tabId);
      if (episode.url !== pending.expectedUrl || pendingApprovals.get(tabId) !== pending) {
        return { opened: false, error: "The episode changed. Retry loading subtitles on the current episode." };
      }
      if (pending.approvalTabId !== undefined) {
        try {
          await chrome.tabs.update(pending.approvalTabId, { active: true });
          return { opened: true };
        } catch {
          // The user may have closed the previous approval tab.
          pending.approvalTabId = undefined;
        }
      }
      const tab = await chrome.tabs.create({
        url: `chrome-extension://${pending.extensionId}/popup-ui.html`,
        active: true,
        openerTabId: tabId,
      });
      if (tab.id === undefined) throw new Error("Chrome did not open the approval tab.");
      pending.approvalTabId = tab.id;
      return { opened: true };
    } catch (error) {
      return {
        opened: false,
        error: error instanceof Error ? error.message : "Open asbplayer from the toolbar to approve the connection.",
      };
    }
  })();
  pending.opening = opening;
  try {
    return await opening;
  } finally {
    if (pending.opening === opening) pending.opening = undefined;
  }
}

type Approval = { state: "approved" | "pending" | "denied" };
type BoundMedia = {
  id: string;
  type: "streaming" | "local";
  title?: string;
  active: boolean;
  loadedSubtitles: { fileName: string }[];
};
type MediaResponse = { media: BoundMedia[] };
type RpcResponse = {
  jsonrpc: string;
  id: string;
  result?: unknown;
  error?: { code: number; message: string };
};

class RpcError extends Error {
  constructor(message: string, readonly code?: number) {
    super(message);
  }
}

class AsbplayerConnection {
  private port: chrome.runtime.Port;
  private disconnectedError?: Error;
  private requests = new Map<string, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
    timeout: ReturnType<typeof setTimeout>;
  }>();

  constructor(extensionId: string) {
    this.port = chrome.runtime.connect(extensionId, { name: "asbplayer-external-v1" });
    this.port.onMessage.addListener(this.onMessage);
    this.port.onDisconnect.addListener(this.onDisconnect);
  }

  private onMessage = (message: RpcResponse) => {
    if (message?.jsonrpc !== "2.0") return;
    const request = this.requests.get(message.id);
    if (!request) return;
    clearTimeout(request.timeout);
    this.requests.delete(message.id);
    if (message.error) {
      request.reject(new RpcError(message.error.message, message.error.code));
    } else if (Object.prototype.hasOwnProperty.call(message, "result")) {
      request.resolve(message.result);
    } else {
      request.reject(new Error("asbplayer returned an invalid response."));
    }
  };

  private onDisconnect = () => {
    // Reading lastError here also consumes Chrome's otherwise unhandled error.
    const reason = chrome.runtime.lastError?.message;
    this.rejectPending(new Error(reason || "The connection to asbplayer closed."));
  };

  private rejectPending(error: Error) {
    this.disconnectedError = error;
    for (const request of this.requests.values()) {
      clearTimeout(request.timeout);
      request.reject(error);
    }
    this.requests.clear();
  }

  request<T>(method: string, params: object = {}): Promise<T> {
    if (this.disconnectedError) return Promise.reject(this.disconnectedError);
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const timeout = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error(`asbplayer timed out while processing ${method}.`));
      }, requestTimeoutMs);
      this.requests.set(id, {
        resolve: (value) => resolve(value as T),
        reject,
        timeout,
      });
      try {
        this.port.postMessage({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timeout);
        this.requests.delete(id);
        reject(error);
      }
    });
  }

  get disconnected() {
    return !!this.disconnectedError;
  }

  close() {
    this.port.onMessage.removeListener(this.onMessage);
    this.port.onDisconnect.removeListener(this.onDisconnect);
    this.rejectPending(new Error("The connection to asbplayer closed."));
    this.port.disconnect();
  }
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function checkEpisodeUrl(tabId: number, expectedUrl: string) {
  const tab = await chrome.tabs.get(tabId);
  if (tab.url !== expectedUrl) {
    throw new Error("The episode changed before subtitles could load. Retry on the current episode.");
  }
  return tab;
}

async function checkTargetTab(tabId: number, expectedUrl: string) {
  const [tab, activeTabs, allActiveTabs] = await Promise.all([
    checkEpisodeUrl(tabId, expectedUrl),
    chrome.tabs.query({ active: true, lastFocusedWindow: true }),
    chrome.tabs.query({ active: true }),
  ]);
  if (activeTabs[0]?.id !== tabId) {
    throw new Error("Keep the episode tab active while loading subtitles, then retry.");
  }
  if (allActiveTabs.some((other) => other.id !== tabId && other.title === tab.title)) {
    throw new Error("Multiple active tabs have the same episode title. Keep just one active, then retry.");
  }
  return tab;
}

/** Returns null only when the external API is unavailable (legacy asbplayer). */
export async function loadSubtitlesIntoAsbplayer(
  tabId: number,
  name: string,
  base64: string,
  onApprovalRequired: () => Promise<void>,
  expectedUrl?: string,
): Promise<boolean | null> {
  const originalTab = await chrome.tabs.get(tabId);
  if (!originalTab.url) throw new Error("The episode tab is no longer available.");
  if (expectedUrl && originalTab.url !== expectedUrl) {
    throw new Error("The episode changed before subtitles could load. Retry on the current episode.");
  }
  const manifest = chrome.runtime.getManifest();
  const isFirefox = chrome.runtime.getURL("").startsWith("moz-extension:");
  const extensionId = isFirefox
    ? (/Android/i.test(navigator.userAgent) ? firefoxAndroidAsbplayerId : firefoxAsbplayerId)
    : chromeAsbplayerId;
  let connection: AsbplayerConnection;
  try {
    connection = new AsbplayerConnection(extensionId);
  } catch {
    return null;
  }
  let pendingApproval: PendingApproval | undefined;
  try {
    let approval: Approval;
    try {
      approval = await connection.request<Approval>("initialize", {
        name: manifest.name,
        version: manifest.version,
      });
    } catch (error) {
      // Older versions have no external port listener. Once the handshake has
      // succeeded, errors and declined consent must never use simulated drops.
      if (connection.disconnected || (error instanceof RpcError && error.code === -32601)) {
        return null;
      }
      throw error;
    }

    if (approval.state === "pending") {
      pendingApproval = { extensionId, expectedUrl: originalTab.url };
      pendingApprovals.set(tabId, pendingApproval);
      await onApprovalRequired();
      for (let attempt = 0; attempt < 120 && approval.state === "pending"; attempt++) {
        await sleep(1000);
        await checkEpisodeUrl(tabId, originalTab.url);
        approval = await connection.request<Approval>("approval-state");
      }
    }
    if (approval.state !== "approved") {
      throw new Error(approval.state === "denied"
        ? "asbplayer denied access. Open asbplayer → External extensions and allow this extension before retrying."
        : "Approval is still pending. Open asbplayer → External extensions, click Approve, then Confirm, and retry.");
    }

    if (pendingApproval?.approvalTabId !== undefined) {
      await checkEpisodeUrl(tabId, originalTab.url);
      const activeTabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (activeTabs[0]?.id === pendingApproval.approvalTabId) {
        // Return from the tab opened by our button, leaving it available in the
        // background. Never switch away from an unrelated tab the user chose.
        await chrome.tabs.update(tabId, { active: true });
        if (originalTab.windowId !== undefined) {
          await chrome.windows.update(originalTab.windowId, { focused: true });
        }
      }
    }

    // Public media IDs are opaque. Match the active tab's title and require a
    // unique streaming video, then use its explicit ID throughout the transfer.
    // Never send a file to whichever tab happens to be active after an await.
    let target: BoundMedia | undefined;
    for (let attempt = 0; attempt < 20; attempt++) {
      const tab = await checkTargetTab(tabId, originalTab.url);
      const { media } = await connection.request<MediaResponse>("get-bound-media");
      const candidates = media.filter((item) =>
        item.type === "streaming" && item.active && item.title === tab.title,
      );
      if (candidates.length > 1) {
        throw new Error("asbplayer found multiple matching videos. Load the downloaded subtitle file manually.");
      }
      if (candidates.length === 1) {
        target = candidates[0];
        break;
      }
      await sleep(500);
    }
    if (!target) {
      throw new Error("asbplayer has not detected this episode's video. Keep the episode open, then retry.");
    }

    await checkTargetTab(tabId, originalTab.url);
    await connection.request("load-subtitles", {
      files: [{ name, base64 }],
      mediaId: target.id,
    });

    // The load response acknowledges delivery, not parsing. asbplayer updates
    // its media registry on a heartbeat, so wait for the filename to appear.
    for (let attempt = 0; attempt < 20; attempt++) {
      await checkTargetTab(tabId, originalTab.url);
      const { media } = await connection.request<MediaResponse>("get-bound-media");
      if (media.some((item) => item.id === target!.id &&
        item.loadedSubtitles.some((subtitle) => subtitle.fileName === name))) {
        return true;
      }
      await sleep(500);
    }
    throw new Error("asbplayer did not confirm loading the subtitles. You can load the downloaded file manually or retry.");
  } finally {
    if (pendingApproval && pendingApprovals.get(tabId) === pendingApproval) {
      pendingApprovals.delete(tabId);
    }
    connection.close();
  }
}

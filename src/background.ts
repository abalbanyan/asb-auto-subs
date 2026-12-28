import { animeSites } from "./animeSites";
import { getAsbplayerIconUrl, loadSubtitlesIntoAsbplayer, openAsbplayerApproval } from "./asbplayer";
import {
  AnimeMetaData,
  DisabledSeries,
  JimakuEntry,
  Subs,
  AnilistObject,
  SubtitlePatterns,
} from "./types";

const lastDownloadedKeyName = "lastDownloadedKey";
const subtitlePatternsKeyName = "subtitlePatterns";
const disabledSeriesKeyName = "disabledSeries";
const disabledKeyName = "disabled";
const apiKeyAttentionFlagName = "highlightApiKeyOnNextSettingsOpen";
const jimakuBaseUrl = "https://jimaku.cc";
const jimakuErrors = new Map([
  [400, "Something went wrong! This shouldn't happen"],
  [401, "Authentification failed. Check your API Key"],
  [404, "Entry not found"],
  [
    429,
    "You downloaded too many subtitles in a short amount of time. Try again in a short bit",
  ],
]);
type EpisodeNavigation = {
  url: string;
  documentId?: string;
  revision: number;
};
const lastProcessedNavigation = new Map<number, EpisodeNavigation>();
const committedNavigation = new Map<number, { documentId?: string; revision: number }>();
let lastMissingApiKeyPromptUrl = "";
const subtitleDownloadsInProgress = new Map<string, Promise<string | undefined>>();

type SubtitleLookup = {
  storageId: string | number;
  anilistId?: number;
  jimakuEntryId?: number;
};

type AnilistIdLookupResult = {
  id: number | null;
  unavailable: boolean;
};

function episodeKey(id: string | number, episode: number) {
  return `${id}_${episode}`;
}

function selectedSubtitleKey(id: string | number, episode: number) {
  return `${episodeKey(id, episode)}_selectedSubtitle`;
}

async function alreadyDownloaded(
  id: string | number,
  episode: number,
  selectedSubtitleName: string,
) {
  const key = episodeKey(id, episode);
  const selectedKey = selectedSubtitleKey(id, episode);
  const result = await chrome.storage.local.get([key, selectedKey]);
  return typeof result[key] === "number" &&
    result[selectedKey] === selectedSubtitleName;
}

function getAnimeSiteKey(url: string) {
  const baseDomainMatcher = /^(?:https?:\/\/)?(?:www\.)?([^\/:?#]+)/;
  const matches = url.match(baseDomainMatcher);
  if (!matches) {
    return null;
  }
  const animeSiteKey = matches[1];
  const animeSite = animeSites.get(animeSiteKey);
  if (!animeSite) {
    return null;
  }
  if (!animeSite.isOnEpSite(url)) {
    return null;
  }
  return animeSiteKey;
}

async function notifyError(tabId: number, error: string) {
  await chrome.tabs.sendMessage(tabId, { action: "notifyError", error });
}

async function notifyMissingJimakuApiKey(tabId: number) {
  await chrome.tabs.sendMessage(tabId, {
    action: "notifyMissingJimakuApiKey",
    message: "A Jimaku API key is required to download subtitles. Click here to set your key.",
  });
}

async function notifyStatus(tabId: number, message: string) {
  await chrome.tabs.sendMessage(tabId, { action: "notifyStatus", message });
}

async function notifySuccess(
  tabId: number,
  loadedIntoAsb: boolean,
  animeMetaData: Pick<AnimeMetaData, "title" | "episode">,
  name: string,
  loadError?: string,
) {
  await chrome.tabs.sendMessage(tabId, {
    action: loadedIntoAsb ? "notifyLoadedIntoAsb" : "notifySuccess",
    title: animeMetaData.title,
    episode: animeMetaData.episode,
    name,
    loadError,
  });
}

async function notifySubtitleSwitched(
  tabId: number,
  animeMetaData: Pick<AnimeMetaData, "title" | "episode">,
  name: string,
) {
  await chrome.tabs.sendMessage(tabId, {
    action: "notifySubtitleSwitched",
    title: animeMetaData.title,
    episode: animeMetaData.episode,
    name,
  });
}

function arrayBufferToBase64(buffer: ArrayBuffer) {
  let binary = "";
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, Array.from(chunk));
  }
  return btoa(binary);
}

async function loadSubsIntoAsb(tabId: number, url: string, name: string, navigationUrl?: string) {
  try {
    const expectedUrl = navigationUrl || (await chrome.tabs.get(tabId)).url;
    const response = await fetch(url);
    if (!response.ok) {
      return {
        loadedIntoAsb: false,
        asbError: "Could not fetch the subtitle contents for asbplayer.",
      };
    }
    const base64 = arrayBufferToBase64(await response.arrayBuffer());
    let result: boolean | null;
    try {
      result = await loadSubtitlesIntoAsbplayer(
        tabId,
        name,
        base64,
        () => chrome.tabs.sendMessage(tabId, {
          action: "notifyAsbplayerApprovalRequired",
          asbplayerIconUrl: getAsbplayerIconUrl(),
          message: `Click the asbplayer extension icon in your browser toolbar (or Extensions menu), choose External extensions, then Approve and Confirm extension ${chrome.runtime.id} to enable automatic loading.`,
          canOpenApproval: !chrome.runtime.getURL("").startsWith("moz-extension:"),
        }).then(() => {}, () => {}),
        expectedUrl,
      );
    } finally {
      await chrome.tabs.sendMessage(tabId, { action: "dismissAsbplayerApproval" })
        .catch(() => {});
    }
    if (result === true) return { loadedIntoAsb: true };
    if (result === false) {
      return { loadedIntoAsb: false, asbError: "asbplayer did not load the subtitle file." };
    }

    // asbplayer versions before v1.23 do not expose the external API.
    const loadedIntoAsb = !!(await chrome.tabs.sendMessage(tabId, {
      action: "loadSubsIntoAsb",
      name,
      base64,
    }));
    return {
      loadedIntoAsb,
      asbError: loadedIntoAsb
        ? undefined
        : "Could not load into asbplayer. Check that it is installed and enabled.",
    };
  } catch (error) {
    console.warn("Failed to load subtitles into asbplayer", error);
    return {
      loadedIntoAsb: false,
      asbError: error instanceof Error
        ? error.message
        : "Could not load into asbplayer. Refresh the episode and try again.",
    };
  }
}

async function fetchAnilistId(
  title: string,
): Promise<AnilistIdLookupResult> {
  const query = `
  query ($title: String) {
    Media (search: $title, type: ANIME) {
      id
    }
  }
  `;
  const url = "https://graphql.anilist.co";
  const options = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      query: query,
      variables: { title: title },
    }),
  };
  try {
    const anilistResponse = await fetch(url, options);
    let anilistObject: AnilistObject | null = null;
    try {
      anilistObject = await anilistResponse.json();
    } catch {
      anilistObject = null;
    }
    if (!anilistResponse.ok) {
      return <AnilistIdLookupResult>{
        id: null,
        unavailable: anilistResponse.status === 403,
      };
    }
    return <AnilistIdLookupResult>{
      id: anilistObject?.data?.Media?.id || null,
      unavailable: !!anilistObject?.errors?.some((error) => error.status === 403),
    };
  } catch (e) {
    if (typeof e === "string") {
      e.toUpperCase();
    } else if (e instanceof Error) {
      console.error(e.message);
    }
    return <AnilistIdLookupResult>{
      id: null,
      unavailable: true,
    };
  }
}

async function getJimakuApiKey() {
  const localStorageAPIKey = await chrome.storage.sync.get("apiKey");
  return localStorageAPIKey["apiKey"];
}

function hasJimakuApiKey(apiKey: unknown) {
  return typeof apiKey === "string" && apiKey.trim().length > 0;
}

async function hasStoredJimakuApiKey() {
  const { apiKey } = await chrome.storage.sync.get("apiKey");
  return hasJimakuApiKey(apiKey);
}

async function openExtensionPopup(highlightApiKey = false) {
  if (highlightApiKey) {
    await chrome.storage.local.set({ [apiKeyAttentionFlagName]: true });
  }

  try {
    await chrome.action.openPopup();
  } catch {
    return;
  }
}

async function promptForMissingJimakuApiKey(
  tabId: number,
  url: string,
  showTabNotification = true,
) {
  if (lastMissingApiKeyPromptUrl !== url) {
    lastMissingApiKeyPromptUrl = url;
    await openExtensionPopup(true);
  }
  if (!showTabNotification) return;
  await notifyMissingJimakuApiKey(tabId);
}

function jimakuErrorForStatus(status: number) {
  return jimakuErrors.get(status) || "Something went wrong";
}

async function fetchJimakuEntries(search: {
  anilistId?: number;
  title?: string;
}) {
  const jimakuAPIKey = await getJimakuApiKey();
  const searchUrl = new URL("/api/entries/search", jimakuBaseUrl);

  if (typeof search.anilistId === "number") {
    searchUrl.searchParams.set("anilist_id", String(search.anilistId));
  } else if (search.title?.trim()) {
    searchUrl.searchParams.set("query", search.title.trim());
    searchUrl.searchParams.set("anime", "true");
  } else {
    return [];
  }

  try {
    const searchResponse = await fetch(searchUrl.toString(), {
      method: "GET",
      headers: {
        Authorization: `${jimakuAPIKey}`,
      },
    });

    if (!searchResponse.ok) {
      return jimakuErrorForStatus(searchResponse.status);
    }

    return jimakuEntriesFromResponse(await searchResponse.json());
  } catch (e) {
    if (typeof e === "string") {
      e.toUpperCase();
    } else if (e instanceof Error) {
      console.error(e.message);
    }
    return "There was an error";
  }
}

function jimakuEntriesFromResponse(response: unknown) {
  if (Array.isArray(response)) return <JimakuEntry[]>response;
  if (response && typeof response === "object" && "id" in response) {
    return <JimakuEntry[]>[response];
  }
  return [];
}

function jimakuEntryUrl(entryId: number) {
  const url = new URL(`/entry/${entryId}`, jimakuBaseUrl);
  return url.toString();
}

async function resolveSubtitleLookup(
  title: string,
  anilistId?: number | null,
  statusTabId?: number,
) {
  if (typeof anilistId === "number" && Number.isFinite(anilistId)) {
    return <SubtitleLookup>{
      storageId: anilistId,
      anilistId,
    };
  }

  const fetchedAnilistId = await fetchAnilistId(title);
  if (fetchedAnilistId.id) {
    return <SubtitleLookup>{
      storageId: fetchedAnilistId.id,
      anilistId: fetchedAnilistId.id,
    };
  }

  if (fetchedAnilistId.unavailable && statusTabId) {
    await notifyStatus(
      statusTabId,
      "AniList API unavailable, falling back to Jimaku title search...",
    );
  }

  const jimakuEntries = await fetchJimakuEntries({ title });
  if (typeof jimakuEntries === "string") return jimakuEntries;
  const jimakuEntry = jimakuEntries[0];
  if (!jimakuEntry) return null;

  return <SubtitleLookup>{
    storageId: `jimaku:${jimakuEntry.id}`,
    anilistId: jimakuEntry.anilist_id,
    jimakuEntryId: jimakuEntry.id,
  };
}

async function fetchJimakuEntriesForLookup(lookup: SubtitleLookup) {
  if (lookup.jimakuEntryId) {
    return <JimakuEntry[]>[{ id: lookup.jimakuEntryId }];
  }
  return await fetchJimakuEntries({ anilistId: lookup.anilistId });
}

async function getAnimeMetaData(tabId: number, animeSiteKey: string) {
  const animeMetaData: AnimeMetaData = await chrome.tabs.sendMessage(tabId, {
    action: "getAnimeMetaData",
    animeSiteKey,
  });
  console.table(animeMetaData);
  return animeMetaData || null;
}

async function getCurrentAnimeMetaData() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab?.id || !tab.url) return null;

  const animeSiteKey = getAnimeSiteKey(tab.url);
  if (!animeSiteKey) return null;

  await chrome.scripting.insertCSS({
    target: { tabId: tab.id },
    files: ["css/index.css"],
  });
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ["dist/injectScript.js"],
  });

  return await getAnimeMetaData(tab.id, animeSiteKey);
}

async function currentAnimeContext() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab?.id || !tab.url) return null;

  const animeSiteKey = getAnimeSiteKey(tab.url);
  if (!animeSiteKey) return null;

  await chrome.scripting.insertCSS({
    target: { tabId: tab.id },
    files: ["css/index.css"],
  });
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    files: ["dist/injectScript.js"],
  });

  const animeMetaData = await getAnimeMetaData(tab.id, animeSiteKey);
  if (!animeMetaData?.title || !animeMetaData.episode) return null;

  const subtitleLookup = await resolveSubtitleLookup(
    animeMetaData.title,
    animeMetaData.anilistId,
    tab.id,
  );
  if (!subtitleLookup || typeof subtitleLookup === "string") return null;

  return {
    ...animeMetaData,
    tabId: tab.id,
    anilistId: subtitleLookup.anilistId,
    subtitleLookup,
  };
}

async function fetchSubtitleFiles(lookup: SubtitleLookup, episode?: number) {
  const jimakuAPIKey = await getJimakuApiKey();

  try {
    const jimakuEntry = await fetchJimakuEntriesForLookup(lookup);
    if (typeof jimakuEntry === "string") {
      return jimakuEntry;
    }
    if (jimakuEntry.length === 0) {
      return `No subtitles found for this anime`;
    }
    const id = jimakuEntry[0].id;
    const filesUrl = new URL(`/api/entries/${id}/files`, jimakuBaseUrl);
    if (typeof episode === "number") {
      filesUrl.searchParams.set("episode", String(episode));
    }
    const filesResponse = await fetch(filesUrl.toString(), {
      method: "GET",
      headers: {
        Authorization: `${jimakuAPIKey}`,
      },
    });
    if (!filesResponse.ok) {
      return jimakuErrorForStatus(filesResponse.status);
    }
    return <Subs[]>await filesResponse.json();
  } catch (e) {
    if (typeof e === "string") {
      e.toUpperCase();
    } else if (e instanceof Error) {
      console.error(e.message);
    }
    return "There was an error";
  }
}

async function fetchSubs(lookup: SubtitleLookup, episode: number) {
  const subs = await fetchSubtitleFiles(lookup, episode);
  if (typeof subs === "string") return subs;
  if (subs.length === 0) {
    return `No subtitles for episode ${episode} could be found`;
  }
  return subs;
}

async function markMultipleAsDownloaded(filename: string, id: string | number) {
  const rangePattern = /\d+[-~]\d+/;
  const match = filename.match(rangePattern);
  if (!match) return;
  const episodeRange = match[0];
  let episodes;
  if (episodeRange.includes("-")) {
    episodes = episodeRange.split("-").map((episode) => parseInt(episode));
  } else {
    episodes = episodeRange.split("~").map((episode) => parseInt(episode));
  }
  for (let i = episodes[0]; i < episodes[1]; i++) {
    const key = episodeKey(id, i);
    await chrome.storage.local.set({ [key]: true });
  }
}

async function subtitlePatternForTitle(title: string) {
  const result = await chrome.storage.sync.get(subtitlePatternsKeyName);
  const patterns = <SubtitlePatterns>(result[subtitlePatternsKeyName] || {});
  return patterns[title]?.trim();
}

async function isSeriesDisabled(title: string) {
  const result = await chrome.storage.sync.get(disabledSeriesKeyName);
  const disabledSeries = <DisabledSeries>(result[disabledSeriesKeyName] || {});
  return !!disabledSeries[title];
}

async function isExtensionDisabled() {
  return !!(await chrome.storage.sync.get(disabledKeyName))[disabledKeyName];
}

function selectSubtitleFile(subs: Subs[], preferredPattern?: string) {
  if (preferredPattern) {
    const normalizedPattern = normalizeSubtitlePattern(preferredPattern);
    const preferredSub = subs.find((sub) =>
      normalizeSubtitlePattern(sub.name).includes(normalizedPattern),
    );
    if (preferredSub) return preferredSub;
  }

  const compressedFileEndings = [".zip", ".rar", ".7z"];
  const nonCompressedSub = subs.find((sub) => {
    for (let cfe of compressedFileEndings) {
      if (sub.name.endsWith(cfe)) return false;
    }
    return true;
  });
  return nonCompressedSub ? nonCompressedSub : subs[0];
}

function normalizeSubtitlePattern(value: string) {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function startSubtitleDownload(
  url: string,
  name: string,
  lookup: SubtitleLookup,
  episode: number,
) {
  const key = episodeKey(lookup.storageId, episode);
  const downloadKey = `${key}:${name}`;
  const inProgress = subtitleDownloadsInProgress.get(downloadKey);
  if (inProgress) return inProgress;
  let finishDownload!: (error?: string) => void;
  const pendingDownload = new Promise<string | undefined>((resolve) => {
    finishDownload = (error) => {
      subtitleDownloadsInProgress.delete(downloadKey);
      resolve(error);
    };
  });
  subtitleDownloadsInProgress.set(downloadKey, pendingDownload);

  try {
    chrome.downloads.download(
      {
        url,
        filename: `subs/${name}`,
        saveAs: false,
      },
      async (downloadId) => {
        let downloadErrorMessage: string | undefined;
        try {
          const downloadError = chrome.runtime.lastError;
          if (downloadError || typeof downloadId !== "number") {
            downloadErrorMessage = downloadError?.message || "Chrome could not start the subtitle download.";
            console.warn("Failed to download subtitles", downloadErrorMessage);
            return;
          }

          const isArchive = [".zip", ".rar", ".7z"].some((ending) =>
            name.endsWith(ending),
          );
          if (isArchive) {
            await markMultipleAsDownloaded(name, lookup.storageId);
          }
          await chrome.storage.local.set({
            ...(isArchive ? {} : { [lastDownloadedKeyName]: key }),
            [key]: downloadId,
            [selectedSubtitleKey(lookup.storageId, episode)]: name,
          });
        } catch (error) {
          console.warn("Failed to record subtitle download", error);
        } finally {
          finishDownload(downloadErrorMessage);
        }
      },
    );
  } catch (error) {
    console.warn("Failed to start subtitle download", error);
    finishDownload(error instanceof Error ? error.message : "Could not start the subtitle download.");
  }
  return pendingDownload;
}

async function downloadSubs(
  tabId: number,
  title: string,
  lookup: SubtitleLookup,
  episode: number,
  expectedUrl?: string,
) {
  const subs = await fetchSubs(lookup, episode);
  if (typeof subs === "string") {
    return { error: subs };
  }

  const compressedFileEndings = [".zip", ".rar", ".7z"];
  const preferredPattern = await subtitlePatternForTitle(title);
  const { url, name } = selectSubtitleFile(subs, preferredPattern);
  const hasAlreadyBeenDownloaded = await alreadyDownloaded(
    lookup.storageId,
    episode,
    name,
  );
  const shouldLoadIntoAsb = !compressedFileEndings.some((ending) =>
    name.endsWith(ending),
  );

  if (expectedUrl && (await chrome.tabs.get(tabId)).url !== expectedUrl) {
    return { cancelled: true };
  }

  // Download immediately even when the asbplayer approval is still pending.
  const downloadResult = hasAlreadyBeenDownloaded
    ? Promise.resolve(undefined)
    : startSubtitleDownload(url, name, lookup, episode);
  const { loadedIntoAsb, asbError } = shouldLoadIntoAsb
    ? await loadSubsIntoAsb(tabId, url, name, expectedUrl)
    : { loadedIntoAsb: false, asbError: undefined };
  const downloadError = await downloadResult;
  if (downloadError) return { error: downloadError, loadedIntoAsb, asbError, name };

  // A downloaded file may still need loading after approval, a refresh, or an
  // asbplayer update. Only suppress the duplicate download, not the load attempt.
  if (hasAlreadyBeenDownloaded) {
    return {
      alreadyDownloaded: !shouldLoadIntoAsb,
      loadedIntoAsb,
      asbError,
      name,
    };
  }

  return { loadedIntoAsb, asbError, name };
}

async function removeLastDownloaded() {
  const storedAutoDelete = (await chrome.storage.sync.get("autoDelete"))
    .autoDelete;
  const autoDelete = storedAutoDelete ?? true;
  if (!autoDelete) return;
  const lastDownloadedKey = (await chrome.storage.local.get(lastDownloadedKeyName))[lastDownloadedKeyName];
  if (typeof lastDownloadedKey !== "string") return;
  const downloadId = (await chrome.storage.local.get(lastDownloadedKey))[lastDownloadedKey];
  if (typeof downloadId !== "number") return;
  try {
    await chrome.downloads.removeFile(downloadId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.includes("Download file already deleted")) throw error;
  }
  await chrome.storage.local.remove([lastDownloadedKey, `${lastDownloadedKey}_selectedSubtitle`]);
}

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason !== "install") return;
  openExtensionPopup().catch((error) => {
    console.error("Failed to open extension popup on install", error);
  });
});

type EpisodeNavigationDetails = Pick<chrome.webNavigation.WebNavigationFramedCallbackDetails,
  "tabId" | "frameId" | "url" | "documentId">;

async function handleEpisodeNavigation(details: EpisodeNavigationDetails) {
  if (details.frameId !== 0) return;
  const revision = committedNavigation.get(details.tabId)?.revision || 0;
  const tab = await chrome.tabs.get(details.tabId);
  if (tab.url !== details.url || await isExtensionDisabled()) return;
  const committed = committedNavigation.get(details.tabId);
  if ((committed?.revision || 0) !== revision) return;
  if (details.documentId && committed?.documentId && details.documentId !== committed.documentId) return;

  const previous = lastProcessedNavigation.get(details.tabId);
  if (previous?.url === details.url && previous.documentId === details.documentId && previous.revision === revision) return;
  const navigation: EpisodeNavigation = { url: details.url, documentId: details.documentId, revision };
  lastProcessedNavigation.set(details.tabId, navigation);
  const isCurrentNavigation = async () =>
    lastProcessedNavigation.get(details.tabId) === navigation &&
    (await chrome.tabs.get(details.tabId)).url === details.url;

  const animeSiteKey = getAnimeSiteKey(details.url);
  if (!animeSiteKey) return;
  await chrome.scripting.insertCSS({
    target: { tabId: details.tabId },
    files: ["css/index.css"],
  });
  await chrome.scripting.executeScript({
    target: { tabId: details.tabId },
    files: ["dist/injectScript.js"],
  });
  if (!(await isCurrentNavigation())) return;

  if (!(await hasStoredJimakuApiKey())) {
    await promptForMissingJimakuApiKey(details.tabId, details.url);
    return;
  }

  const animeMetaData = await getAnimeMetaData(details.tabId, animeSiteKey);
  if (!animeMetaData || !(await isCurrentNavigation())) return;
  const { title, episode } = animeMetaData;
  if (!episode || !title) {
    await notifyError(details.tabId, "Couldn't get anime data");
    return;
  }
  if (await isSeriesDisabled(title)) return;
  const subtitleLookup = await resolveSubtitleLookup(title, animeMetaData.anilistId, details.tabId);
  if (!(await isCurrentNavigation())) return;
  if (typeof subtitleLookup === "string") {
    await notifyError(details.tabId, subtitleLookup);
    return;
  }
  if (!subtitleLookup) {
    await notifyError(details.tabId, "Failed resolving subtitles entry");
    return;
  }
  if (await isExtensionDisabled() || await isSeriesDisabled(title)) return;

  // A reload must retry asbplayer's handshake without deleting and downloading
  // the current subtitle again. Auto-delete still applies to a different episode.
  const lastDownloadedKey = (await chrome.storage.local.get(lastDownloadedKeyName))[lastDownloadedKeyName];
  if (typeof lastDownloadedKey === "string" && lastDownloadedKey !== episodeKey(subtitleLookup.storageId, episode)) {
    await removeLastDownloaded();
  }
  if (!(await isCurrentNavigation())) return;
  const result = await downloadSubs(details.tabId, title, subtitleLookup, episode, details.url);
  if (result.cancelled || !(await isCurrentNavigation())) return;
  if (result.alreadyDownloaded) {
    await chrome.tabs.sendMessage(details.tabId, { action: "alreadyDownloadedInfo" });
  } else if (result.error) {
    await notifyError(details.tabId, result.error);
  } else if (result.name) {
    await notifySuccess(details.tabId, !!result.loadedIntoAsb, { title, episode }, result.name, result.asbError);
  }
}

chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return;
  const revision = (committedNavigation.get(details.tabId)?.revision || 0) + 1;
  committedNavigation.set(details.tabId, { documentId: details.documentId, revision });
  lastProcessedNavigation.delete(details.tabId);
});

const onEpisodeNavigation = (details: chrome.webNavigation.WebNavigationFramedCallbackDetails) =>
  handleEpisodeNavigation(details).catch((error) => {
    console.error("Failed to load subtitles after navigation", error);
  });

chrome.webNavigation.onCompleted.addListener(onEpisodeNavigation);
chrome.webNavigation.onHistoryStateUpdated.addListener(onEpisodeNavigation);

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "openAsbplayerApproval") {
    if (sender.tab?.id === undefined) {
      sendResponse({ opened: false, error: "Open the approval request from the episode tab." });
      return;
    }
    openAsbplayerApproval(sender.tab.id).then(sendResponse, () => {
      sendResponse({ opened: false, error: "Could not open asbplayer. Open it from the toolbar and choose External extensions." });
    });
    return true;
  }

  if (message.action === "getCurrentAnimeMetaData") {
    getCurrentAnimeMetaData().then(sendResponse);
    return true;
  }

  if (message.action === "getJimakuSubtitlesLink") {
    (async () => {
      const title = typeof message.title === "string" ? message.title : "";
      const anilistId =
        typeof message.anilistId === "number" &&
        Number.isFinite(message.anilistId)
          ? message.anilistId
          : null;

      if (!anilistId && !title) {
        sendResponse(null);
        return;
      }

      const subtitleLookup = await resolveSubtitleLookup(title, anilistId);
      if (!subtitleLookup || typeof subtitleLookup === "string") {
        sendResponse(null);
        return;
      }

      const jimakuEntry = await fetchJimakuEntriesForLookup(subtitleLookup);
      if (typeof jimakuEntry === "string" || jimakuEntry.length === 0) {
        sendResponse(null);
        return;
      }

      sendResponse({ url: jimakuEntryUrl(jimakuEntry[0].id) });
    })();
    return true;
  }

  if (message.action === "getSeriesSubtitles") {
    (async () => {
      const title = typeof message.title === "string" ? message.title : "";
      const episode =
        typeof message.episode === "number" && Number.isFinite(message.episode)
          ? message.episode
          : null;
      const anilistId =
        typeof message.anilistId === "number" &&
        Number.isFinite(message.anilistId)
          ? message.anilistId
          : null;

      if (!anilistId && !title) {
        sendResponse({ subs: [] });
        return;
      }

      const subtitleLookup = await resolveSubtitleLookup(title, anilistId);
      if (!subtitleLookup || typeof subtitleLookup === "string") {
        sendResponse({ subs: [] });
        return;
      }

      const hasEpisode = typeof episode === "number";
      let subs = hasEpisode
        ? await fetchSubtitleFiles(subtitleLookup, episode)
        : await fetchSubtitleFiles(subtitleLookup);
      if (hasEpisode && (typeof subs === "string" || subs.length === 0)) {
        subs = await fetchSubtitleFiles(subtitleLookup);
      }
      if (typeof subs === "string") {
        sendResponse({ subs: [], error: subs });
        return;
      }

      sendResponse({ subs });
    })();
    return true;
  }

  if (message.action === "openExtensionPopup") {
    openExtensionPopup(true).then(sendResponse);
    return true;
  }

  if (message.action === "refreshCurrentSubtitles") {
    (async () => {
      if (await isExtensionDisabled()) {
        sendResponse({ refreshed: false });
        return;
      }
      const context = await currentAnimeContext();
      if (
        !context ||
        await isExtensionDisabled() ||
        await isSeriesDisabled(context.title)
      ) {
        sendResponse({ refreshed: false });
        return;
      }

      const result = await downloadSubs(
        context.tabId,
        context.title,
        context.subtitleLookup,
        context.episode,
      );
      if (
        message.notifySwitch &&
        result.loadedIntoAsb &&
        result.name &&
        !result.alreadyDownloaded
      ) {
        await notifySubtitleSwitched(
          context.tabId,
          { title: context.title, episode: context.episode },
          result.name,
        );
      }
      sendResponse({
        refreshed: !!result.loadedIntoAsb,
        alreadyDownloaded: !!result.alreadyDownloaded,
        error: result.error || result.asbError,
      });
    })();
    return true;
  }

  return;
});

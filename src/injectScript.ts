import { AnimeSite, animeSites } from "./animeSites";

const globalWindow = window as typeof window & { asbAutoSubsInjected?: boolean };

type ToastOptions = {
  persistent?: boolean;
  dismissOnApiKeySet?: boolean;
  dismissOnAsbplayerApproval?: boolean;
  inlineIcon?: { beforeText: string; src: string };
  onClick?: () => void;
  action?: {
    label: string;
    onClick: () => void | Promise<void>;
  };
};

const missingApiKeyToastClassName = "subs-toast-missing-api-key";
const asbplayerApprovalToastClassName = "subs-toast-asbplayer-approval";

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getAnimeMetaData(animeSite: AnimeSite) {
  const retryDelayMs = 250;
  const maxAttempts = 40;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (animeSite.isMetaDataReady && !animeSite.isMetaDataReady()) {
      await sleep(retryDelayMs);
      continue;
    }

    const anilistId = animeSite.getAnilistId();
    const title = animeSite.getTitle();
    const episode = animeSite.getEpisode();
    if (episode && (anilistId || title)) {
      return { anilistId, title, episode };
    }
    if (!animeSite.isMetaDataReady) {
      return { anilistId, title, episode };
    }
    await sleep(retryDelayMs);
  }

  if (animeSite.isMetaDataReady) {
    return { anilistId: null, title: null, episode: null };
  }

  const anilistId = animeSite.getAnilistId();
  const title = animeSite.getTitle();
  const episode = animeSite.getEpisode();
  return { anilistId, title, episode };
}

async function loadSubsIntoAsb(name: string, base64: string) {
  const retryDelayMs = 250;
  const maxAttempts = 20;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const dragTarget = document.querySelector(".asbplayer-drag-zone-initial");
    if (dragTarget) {
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      const file = new File([bytes], name, { type: "text/plain" });
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);
      const dropEvent = new DragEvent("drop", {
        // Keep the event on the drop target: a body-level handler can cancel a
        // rejected drop and otherwise make it appear to have been accepted.
        bubbles: false,
        cancelable: true,
        dataTransfer,
      });
      dragTarget.dispatchEvent(dropEvent);
      return dropEvent.defaultPrevented;
    }
    await sleep(retryDelayMs);
  }

  return false;
}

if (!globalWindow.asbAutoSubsInjected) {
  globalWindow.asbAutoSubsInjected = true;

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    switch (message.action) {
      case "alreadyDownloadedInfo":
        createToast("Subtitles already downloaded once", "#ff9318d3");
        break;
      case "getAnimeMetaData":
        const animeSite: AnimeSite = animeSites.get(message.animeSiteKey)!;
        getAnimeMetaData(animeSite).then(({ anilistId, title, episode }) => {
          if (!episode || (!anilistId && !title)) {
            createToast("Couldn't get anime data", "#a51f07");
            sendResponse(null);
            return;
          }
          sendResponse({ anilistId, title, episode });
        });
        return true;
      case "loadSubsIntoAsb":
        loadSubsIntoAsb(message.name, message.base64).then(sendResponse);
        return true;
      case "notifyError":
        createToast(message.error, "#a51f07");
        break;
      case "notifyStatus":
        createToast(message.message, "#b7791f");
        break;
      case "notifyAsbplayerApprovalRequired":
        removeAsbplayerApprovalToasts();
        createToast(message.message, "#b7791f", {
          persistent: true,
          dismissOnAsbplayerApproval: true,
          inlineIcon: typeof message.asbplayerIconUrl === "string"
            ? { beforeText: "asbplayer", src: message.asbplayerIconUrl }
            : undefined,
          action: message.canOpenApproval ? {
            label: "Open asbplayer",
            onClick: async () => {
              const response = await chrome.runtime.sendMessage({
                action: "openAsbplayerApproval",
              });
              if (!response?.opened) {
                throw new Error(response?.error ||
                  "Could not open asbplayer. Click its toolbar icon and choose External extensions.");
              }
            },
          } : undefined,
        });
        break;
      case "dismissAsbplayerApproval":
        removeAsbplayerApprovalToasts();
        break;
      case "notifyMissingJimakuApiKey":
        createToast(message.message, "#a51f07", {
          persistent: true,
          dismissOnApiKeySet: true,
          onClick: () => {
            chrome.runtime.sendMessage({ action: "openExtensionPopup" });
          },
        });
        break;
      case "notifyLoadedIntoAsb":
        createToast(
          loadedSubtitlesMessage("Loaded subtitles", message),
          "#0a9611",
        );
        break;
      case "notifySubtitleSwitched":
        createToast(
          subtitleSwitchedMessage("Switched loaded subtitle file", message),
          "#0a9611",
        );
        break;
      case "notifySuccess":
        createToast(
          message.loadError
            ? `${successMessage("Subtitles downloaded", message)}. ${message.loadError}`
            : successMessage("Successfully downloaded subtitles", message),
          message.loadError ? "#b7791f" : "#0a9611",
        );
    }
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "sync") return;
    if (!hasJimakuApiKey(changes.apiKey?.newValue)) return;
    removeMissingApiKeyToasts();
  });
}

function hasJimakuApiKey(apiKey: unknown) {
  return typeof apiKey === "string" && apiKey.trim().length > 0;
}

function successMessage(
  baseMessage: string,
  message: { title?: unknown; episode?: unknown },
) {
  const title = typeof message.title === "string" ? message.title.trim() : "";
  const episode =
    typeof message.episode === "number" && Number.isFinite(message.episode)
      ? message.episode
      : null;

  if (!title || episode === null) return baseMessage;
  return `${baseMessage} for ${title} episode ${episode}`;
}

function loadedSubtitlesMessage(
  baseMessage: string,
  message: { title?: unknown; episode?: unknown; name?: unknown },
) {
  const name = typeof message.name === "string" ? message.name.trim() : "";
  const prefix = successMessage(baseMessage, message);
  if (!name) return prefix;
  return `${prefix}: ${name}`;
}

function subtitleSwitchedMessage(
  baseMessage: string,
  message: { name?: unknown },
) {
  const name = typeof message.name === "string" ? message.name.trim() : "";
  if (!name) return baseMessage;
  return `${baseMessage}: ${name}`;
}

function createToast(msg: string, color: string, options: ToastOptions = {}) {
  const toastContainer = getToastContainer();
  const toast = document.createElement("div");
  toast.className = "subs-toast";
  if (!options.persistent) {
    toast.classList.add("transient");
  }
  if (options.onClick) {
    toast.classList.add("clickable");
    toast.addEventListener("click", options.onClick);
  }
  if (options.dismissOnApiKeySet) {
    toast.classList.add(missingApiKeyToastClassName);
  }
  if (options.dismissOnAsbplayerApproval) {
    toast.classList.add(asbplayerApprovalToastClassName);
  }
  toast.style.backgroundColor = color;

  const message = document.createElement("span");
  message.className = "subs-toast-message";
  const iconPosition = options.inlineIcon ? msg.indexOf(options.inlineIcon.beforeText) : -1;
  if (options.inlineIcon && iconPosition !== -1) {
    const { beforeText, src } = options.inlineIcon;
    const name = document.createElement("span");
    name.className = "subs-toast-inline-name";
    const icon = document.createElement("img");
    icon.className = "subs-toast-inline-icon";
    icon.src = src;
    icon.alt = "";
    icon.width = 18;
    icon.height = 18;
    icon.setAttribute("aria-hidden", "true");
    icon.addEventListener("error", () => icon.remove(), { once: true });
    name.append(icon, document.createTextNode(beforeText));
    message.append(
      document.createTextNode(msg.slice(0, iconPosition)),
      name,
      document.createTextNode(msg.slice(iconPosition + beforeText.length)),
    );
  } else {
    message.textContent = msg;
  }
  toast.append(message);

  if (options.action) {
    const action = options.action;
    const actionButton = document.createElement("button");
    actionButton.type = "button";
    actionButton.className = "subs-toast-action";
    actionButton.textContent = action.label;
    actionButton.addEventListener("click", async (event) => {
      event.stopPropagation();
      if (!event.isTrusted) return;
      actionButton.disabled = true;
      actionButton.setAttribute("aria-busy", "true");
      try {
        await action.onClick();
      } catch (error) {
        createToast(
          error instanceof Error
            ? error.message
            : "Could not open asbplayer. Click its toolbar icon and choose External extensions.",
          "#a51f07",
        );
      } finally {
        actionButton.disabled = false;
        actionButton.removeAttribute("aria-busy");
      }
    });
    toast.append(actionButton);
  }

  if (options.persistent) {
    const dismissButton = document.createElement("button");
    dismissButton.type = "button";
    dismissButton.className = "subs-toast-dismiss";
    dismissButton.setAttribute("aria-label", "Dismiss notification");
    dismissButton.textContent = "x";
    dismissButton.addEventListener("click", (event) => {
      event.stopPropagation();
      removeToast(toast, toastContainer);
    });
    toast.append(dismissButton);
  }

  toast.classList.add("show");
  toastContainer.append(toast);
  if (options.persistent) return;

  setTimeout(() => {
    removeToast(toast, toastContainer);
  }, 3500);
}

function removeMissingApiKeyToasts() {
  document
    .querySelectorAll<HTMLElement>(`.${missingApiKeyToastClassName}`)
    .forEach((toast) => removeToast(toast));
}

function removeAsbplayerApprovalToasts() {
  document
    .querySelectorAll<HTMLElement>(`.${asbplayerApprovalToastClassName}`)
    .forEach((toast) => removeToast(toast));
}

function removeToast(toast: HTMLElement, toastContainer = toast.parentElement) {
  toast.classList.remove("show");
  toast.remove();
  if (toastContainer && !toastContainer.hasChildNodes()) {
    toastContainer.remove();
  }
}

function getToastContainer() {
  const existingContainer = document.querySelector(".subs-toast-container");
  if (existingContainer instanceof HTMLElement) {
    return existingContainer;
  }

  const toastContainer = document.createElement("div");
  toastContainer.className = "subs-toast-container";
  document.body.append(toastContainer);
  return toastContainer;
}

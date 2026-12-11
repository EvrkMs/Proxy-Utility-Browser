import { getState, saveState, patchState } from "./store.js";
import { tryGetHostname } from "../routing.js";
import * as ProxyService from "./ProxyService.js";
import * as SiteRouter from "./SiteRouter.js";

const pendingProxyAuth = new Map();

function routeThrough(request, proxy, test = false) {
  const info = ProxyService.buildProxyInfo(proxy);
  if ((info.type === "http" || info.type === "https") && proxy.authEnabled) {
    // Resolve credentials only when Firefox challenges this exact request.
    pendingProxyAuth.set(request.requestId, { profile: new WeakRef(proxy), test });
  }
  return [info, null];
}

function onAuthRequired(details) {
  if (details.isProxy !== true) return {};
  const selected = pendingProxyAuth.get(details.requestId);
  const proxy = selected?.profile.deref();
  if (!proxy) return {};

  const active = selected.test
    ? ProxyService.getProxyForTestRequest(details)
    : getState().enabled && ProxyService.getById(proxy.id);
  if (active !== proxy || typeof details.challenger?.host !== "string" ||
      details.challenger.host.toLowerCase() !== proxy.host.toLowerCase() ||
      details.challenger.port !== proxy.port) {
    return {};
  }

  pendingProxyAuth.delete(details.requestId);
  const credentials = ProxyService.getAuthCredentials(proxy);
  return credentials ? { authCredentials: credentials } : {};
}

export function registerBrowserListeners(ready) {
  const allUrls = { urls: ["<all_urls>"] };
  browser.tabs.onUpdated.addListener((tabId, change, tab) => {
    if (change.url || (change.status === "loading" && tab?.url)) {
      SiteRouter.onTabNavigated(tabId, change.url ?? tab.url);
    }
  });
  browser.tabs.onRemoved.addListener(SiteRouter.onTabClosed);

  browser.proxy.onRequest.addListener(async request => {
    await ready;
    pendingProxyAuth.delete(request.requestId);
    const testProxy = ProxyService.getProxyForTestRequest(request);
    if (testProxy) return routeThrough(request, testProxy, true);

    if (request.type === "main_frame") SiteRouter.onTabNavigated(request.tabId, request.url);
    if (!getState().enabled || !ProxyService.hasConfigured() || !tryGetHostname(request.url)) {
      return { type: "direct" };
    }

    let rule;
    if (!getState().tabProxyIds[request.tabId]) {
      if (request.type === "main_frame") {
        rule = SiteRouter.findMatchingRuleForUrl(request.url);
      } else if (request.tabId >= 0) {
        rule = await SiteRouter.findMatchingRule(request.tabId);
      }
    }
    const pinned = ProxyService.getById(getState().tabProxyIds[request.tabId]);
    const proxy = pinned ?? (rule && ProxyService.getEffectiveForRule(rule));
    if (!proxy || !getState().enabled) return { type: "direct" };
    if (request.type === "main_frame" && !request.incognito) {
      patchState({
        lastProxyDecision: {
          scope: pinned ? "tab" : "rule",
          url: request.url,
          tabId: request.tabId,
          proxyType: proxy.type,
          proxyHost: proxy.host,
          proxyPort: proxy.port,
          matchedRuleHost: pinned ? "" : rule.matchHost,
          at: Date.now()
        },
        lastProxyError: ""
      });
    }
    return routeThrough(request, proxy);
  }, allUrls);

  browser.webRequest.onAuthRequired.addListener(onAuthRequired, allUrls, ["blocking"]);
  const forget = ({ requestId }) => { pendingProxyAuth.delete(requestId); };
  browser.webRequest.onBeforeRedirect.addListener(forget, allUrls);
  browser.webRequest.onCompleted.addListener(forget, allUrls);
  browser.webRequest.onErrorOccurred.addListener(forget, allUrls);
  browser.proxy.onError.addListener(error => {
    patchState({ lastProxyError: error?.message ?? "Unknown proxy error" });
  });
}

export function registerMessageListener(ready) {
  browser.runtime.onMessage.addListener((message) => {
    return ready.then(() => handleMessage(message)).catch((error) => {
      throw new Error(error?.message ?? "Unknown error");
    });
  });
}

async function handleMessage(message) {
  switch (message?.type) {
    case "state:get":
      return getState();

    case "tab:setProxy": {
      const { tabId, proxyId } = message.payload ?? {};
      if (!Number.isInteger(tabId) || tabId < 0) throw new Error("Invalid tab.");
      await browser.tabs.get(tabId);
      if (proxyId !== null && !ProxyService.getById(proxyId)) throw new Error("Proxy not found.");
      const tabProxyIds = { ...getState().tabProxyIds };
      if (proxyId === null) delete tabProxyIds[tabId];
      else tabProxyIds[tabId] = proxyId;
      patchState({ tabProxyIds });
      return getState();
    }

    case "extension:setEnabled":
      patchState({ enabled: Boolean(message.payload?.enabled) });
      if (!getState().enabled) {
        for (const [id, entry] of pendingProxyAuth) {
          if (!entry.test) pendingProxyAuth.delete(id);
        }
      }
      await saveState();
      return getState();

    case "proxy:save":
      await ProxyService.save(message.payload ?? {});
      return getState();

    case "proxy:remove":
      await ProxyService.remove(message.payload?.id);
      return getState();

    case "proxy:setDefault":
      await ProxyService.setDefault(message.payload?.id);
      return getState();

    case "proxy:test":
      return ProxyService.testProxy(message.payload ?? {});

    case "rule:addFromTab": {
      const tabs = await browser.tabs.query({
        active: true,
        currentWindow: true
      });
      const tab = tabs[0];

      if (!tab?.id) {
        throw new Error("Active tab not found.");
      }

      await SiteRouter.addRuleFromTab(tab.url);
      return getState();
    }

    case "rule:addManual":
      await SiteRouter.addManualRules([message.payload?.value]);
      return getState();

    case "rule:addTemplate":
      await SiteRouter.addManualRules(message.payload?.values ?? []);
      return getState();

    case "rule:remove":
      await SiteRouter.removeRule(message.payload?.id);
      return getState();

    case "rule:toggle":
      await SiteRouter.toggleRule(message.payload?.id, message.payload?.enabled);
      return getState();

    case "rule:setProxy": {
      const { id, proxyId } = message.payload ?? {};

      if (proxyId && !ProxyService.getById(proxyId)) {
        throw new Error("Proxy not found.");
      }

      await SiteRouter.setRuleProxy(id, proxyId ?? null);
      return getState();
    }

    default:
      return undefined;
  }
}

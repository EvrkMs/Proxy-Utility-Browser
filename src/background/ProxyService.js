import {
  getState,
  patchState,
  saveState,
  normalizeProxy,
  normalizeProxyCheck
} from "./store.js";

const pendingProxyTests = new Map();
const IP_CHECK_URL = "https://api.ipify.org";
function isIpAddress(text) {
  if (typeof text !== "string") return false;
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(text)) {
    return text.split(".").every(octet => Number(octet) <= 255);
  }
  if (!text.includes(":") || !/^[\da-f:.]+$/i.test(text)) return false;
  try {
    return new URL(`http://[${text}]/`).hostname.startsWith("[");
  } catch {
    return false;
  }
}

export function getById(proxyId) {
  if (!proxyId) {
    return null;
  }

  return getState().proxies.find((proxy) => proxy.id === proxyId) ?? null;
}

export function getDefault() {
  const state = getState();
  return getById(state.defaultProxyId) ?? state.proxies[0] ?? null;
}

export function getEffectiveForRule(rule) {
  return getById(rule?.proxyId) ?? getDefault();
}

export function hasConfigured() {
  return getState().proxies.some((proxy) => proxy.host && Number(proxy.port));
}

export function getProxyForTestRequest({ tabId, url, type }) {
  const test = pendingProxyTests.get(tabId);
  if (!test || type !== "main_frame" || test.url !== url) return null;
  if (test.saved && getById(test.proxy.id) !== test.saved) return null;
  return test.proxy;
}

export async function save(raw) {
  const proxy = normalizeProxy(raw);

  if (!proxy.host || !proxy.port) {
    throw new Error("Proxy host and port are required.");
  }

  const original = getById(proxy.id);
  const testResult = await testProxy(proxy, false);
  if (getById(proxy.id) !== original) {
    throw new Error("Proxy profile changed during validation.");
  }

  if (testResult.status === "error") {
    throw new Error(testResult.message || "Proxy validation failed.");
  }

  const state = getState();
  const index = state.proxies.findIndex((item) => item.id === proxy.id);
  const nextProxies = [...state.proxies];

  if (index >= 0) {
    nextProxies[index] = proxy;
  } else {
    nextProxies.unshift(proxy);
  }

  patchState({
    proxies: nextProxies,
    defaultProxyId: state.defaultProxyId ?? proxy.id,
    proxyChecks: {
      ...state.proxyChecks,
      [proxy.id]: normalizeProxyCheck(testResult)
    }
  });

  await saveState();
}

export async function remove(proxyId) {
  const state = getState();
  const nextProxies = state.proxies.filter((proxy) => proxy.id !== proxyId);
  const nextRules = state.rules.map((rule) =>
    rule.proxyId === proxyId
      ? {
          ...rule,
          proxyId: null
        }
      : rule
  );
  const nextChecks = { ...state.proxyChecks };

  delete nextChecks[proxyId];

  patchState({
    proxies: nextProxies,
    proxyChecks: nextChecks,
    tabProxyIds: Object.fromEntries(
      Object.entries(state.tabProxyIds).filter(([, id]) => id !== proxyId)
    ),
    rules: nextRules,
    defaultProxyId:
      state.defaultProxyId === proxyId ? (nextProxies[0]?.id ?? null) : state.defaultProxyId,
    enabled: nextProxies.length === 0 ? false : state.enabled
  });

  await saveState();
}

export async function setDefault(proxyId) {
  if (!getById(proxyId)) {
    throw new Error("Proxy not found.");
  }

  patchState({ defaultProxyId: proxyId });
  await saveState();
}

export function buildProxyInfo(proxy) {
  if (!proxy?.host || !Number(proxy.port)) {
    return { type: "direct" };
  }

  const proxyInfo = {
    type: proxy.type || "https",
    host: proxy.host,
    port: Number(proxy.port)
  };

  if (proxy.type === "socks" || proxy.type === "socks4") {
    proxyInfo.proxyDNS = true;

    const credentials = getAuthCredentials(proxy);
    if (credentials) Object.assign(proxyInfo, credentials);
  }

  return proxyInfo;
}

export function getAuthCredentials(proxy) {
  if (!proxy?.authEnabled || !proxy.username || proxy.password == null) {
    return undefined;
  }

  return {
    username: proxy.username,
    password: proxy.password || ""
  };
}

export async function testProxy(rawProxy, persistCheck = true) {
  const proxy = normalizeProxy(rawProxy ?? {});
  const saved = getById(rawProxy?.id);
  const shouldPersist = persistCheck && saved &&
    ["type", "host", "port", "authEnabled", "username", "password"].every(key => saved[key] === proxy[key]);

  if (!proxy.host || !proxy.port) {
    throw new Error("Proxy host and port are required.");
  }

  const testUrl = `${IP_CHECK_URL}/?proxy_browser_test=${crypto.randomUUID()}`;

  try {
    const [directIp, proxyIp] = await Promise.all([
      fetchIp(IP_CHECK_URL).catch(() => ""),
      fetchIpThroughHiddenTab(testUrl, proxy, saved)
    ]);

    if (saved && getById(proxy.id) !== saved) {
      throw new Error("Proxy profile changed during validation.");
    }

    const sameIpWarning = directIp && proxyIp && directIp === proxyIp;
    const result = normalizeProxyCheck({
      status: "success",
      message: sameIpWarning
        ? `Proxy отвечает, но IP запроса расширения не изменился: ${proxyIp}. Это не гарантирует, что трафик обычных вкладок не проксируется.`
        : `Подключение через proxy прошло успешно. IP: ${proxyIp}.`,
      checkedAt: Date.now(),
      directIp,
      proxyIp
    });

    if (shouldPersist && getById(proxy.id) === saved) {
      await saveCheck(proxy.id, result);
    }

    return result;
  } catch (error) {
    const result = normalizeProxyCheck({
      status: "error",
      message: error?.message || "Не удалось подключиться через proxy.",
      checkedAt: Date.now(),
      directIp: "",
      proxyIp: ""
    });

    if (shouldPersist && getById(proxy.id) === saved) {
      await saveCheck(proxy.id, result);
    }

    return result;
  }
}

async function fetchIp(url) {
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(3000) });

  if (!response.ok) {
    throw new Error(`IP service returned ${response.status}.`);
  }

  const ip = String(await response.text()).trim();

  if (!isIpAddress(ip)) {
    throw new Error("IP service returned an invalid address.");
  }

  return ip;
}

async function fetchIpThroughHiddenTab(url, proxy, saved) {
  // Register the exact tab before navigation can generate a proxy challenge.
  const tab = await browser.tabs.create({ url: "about:blank", active: false });
  const tabId = tab.id;
  pendingProxyTests.set(tabId, { url, proxy, saved });
  let timeout;
  let onUpdated;
  let onCompleted;
  let onError;
  let onRemoved;
  try {
    return await new Promise((resolve, reject) => {
      let verifiedRoute = false;
      let observedIp;
      const finish = () => {
        if (verifiedRoute && observedIp) resolve(observedIp);
      };
      onCompleted = details => {
        if (details.tabId !== tabId || details.url !== url) return;
        const actual = details.proxyInfo;
        if (details.statusCode !== 200 || actual?.host?.toLowerCase() !== proxy.host.toLowerCase() ||
            actual.port !== proxy.port || actual.type !== proxy.type) {
          reject(new Error("Firefox не подтвердил ответ через выбранный прокси."));
          return;
        }
        verifiedRoute = true;
        finish();
      };
      onUpdated = async (id, change, currentTab) => {
        if (id !== tabId || change.status !== "complete" || currentTab.url === "about:blank") return;
        try {
          if (currentTab.url !== url) throw new Error("Unexpected proxy test destination.");
          const [ip] = await browser.tabs.executeScript(tabId, {
            code: "document.body?.innerText.trim()"
          });
          if (!isIpAddress(ip)) {
            throw new Error("Тестовая вкладка не вернула корректный IP.");
          }
          observedIp = ip;
          finish();
        } catch (error) {
          reject(error);
        }
      };
      onError = details => {
        if (details.tabId === tabId && details.url === url) reject(new Error(details.error));
      };
      onRemoved = id => {
        if (id === tabId) reject(new Error("Proxy test tab closed."));
      };
      browser.tabs.onUpdated.addListener(onUpdated);
      browser.tabs.onRemoved.addListener(onRemoved);
      const filter = { urls: [`${IP_CHECK_URL}/*`], types: ["main_frame"] };
      browser.webRequest.onCompleted.addListener(onCompleted, filter);
      browser.webRequest.onErrorOccurred.addListener(onError, filter);
      timeout = setTimeout(() => reject(new Error("Timeout: proxy не ответил за 12 секунд.")), 12000);
      browser.tabs.update(tabId, { url }).catch(reject);
    });
  } finally {
    clearTimeout(timeout);
    pendingProxyTests.delete(tabId);
    browser.tabs.onUpdated.removeListener(onUpdated);
    browser.tabs.onRemoved.removeListener(onRemoved);
    browser.webRequest.onCompleted.removeListener(onCompleted);
    browser.webRequest.onErrorOccurred.removeListener(onError);
    await browser.tabs.remove(tabId).catch(() => {});
  }
}

export async function saveCheck(proxyId, result) {
  const state = getState();

  patchState({
    proxyChecks: {
      ...state.proxyChecks,
      [proxyId]: normalizeProxyCheck(result)
    }
  });

  await saveState();
}

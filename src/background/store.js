import { normalizeHost, normalizePathPrefix } from "../routing.js";

const STORAGE_KEY = "proxy-browser-state";

export const DEFAULT_STATE = {
  enabled: false,
  defaultProxyId: null,
  proxies: [],
  proxyChecks: {},
  lastProxyError: "",
  lastProxyDecision: null,
  rules: [],
  tabHosts: {}
};

let state = cloneState(DEFAULT_STATE);

export function cloneState(value) {
  return JSON.parse(JSON.stringify(value));
}

export function getState() {
  return state;
}

export function setState(nextState) {
  state = nextState;
}

export function patchState(patch) {
  state = { ...state, ...patch };
}

export async function loadState() {
  const stored = await browser.storage.local.get(STORAGE_KEY);
  const raw = stored[STORAGE_KEY];
  state = { ...migrateState(raw), tabHosts: state.tabHosts };
  // Remove legacy passwords and browsing diagnostics from disk on upgrade.
  if (raw && (raw.proxy || raw.tabHosts || raw.tabContexts || "lastProxyDecision" in raw ||
      raw.proxies?.some(proxy => "password" in proxy))) {
    saveState().catch(error => {
      patchState({ lastProxyError: browser.i18n.getMessage("migrationWriteFailed") });
      console.error(error);
    });
  }
}

export async function saveState() {
  const { enabled, defaultProxyId, proxies, rules, proxyChecks } = state;
  await browser.storage.local.set({
    [STORAGE_KEY]: {
      enabled, defaultProxyId, rules, proxyChecks,
      proxies: proxies.map(({ password, ...profile }) => profile)
    }
  });
}

function migrateState(raw) {
  const next = {
    ...cloneState(DEFAULT_STATE),
    enabled: Boolean(raw?.enabled),
    defaultProxyId: raw?.defaultProxyId ?? null,
    proxies: raw?.proxies ?? [],
    proxyChecks: raw?.proxyChecks ?? {},
    rules: raw?.rules ?? []
  };

  if ((!next.proxies || next.proxies.length === 0) && raw?.proxy?.host) {
    const legacy = normalizeProxy({ ...raw.proxy, name: raw.proxy.host });
    next.proxies = [legacy];
    next.defaultProxyId = legacy.id;
  }

  next.proxies = (next.proxies ?? []).map(normalizeProxy);
  next.proxyChecks = Object.fromEntries(
    Object.entries(next.proxyChecks ?? {}).map(([key, value]) => [key, normalizeProxyCheck(value)])
  );
  next.rules = (next.rules ?? []).map(normalizeRule);

  if (!next.proxies.some((proxy) => proxy.id === next.defaultProxyId)) {
    next.defaultProxyId = next.proxies[0]?.id ?? null;
  }

  return next;
}

export function makeId(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

export function normalizeProxy(proxy) {
  const authEnabled = Boolean(proxy.authEnabled ?? proxy.username);
  const normalizedType =
    proxy.type === "http" || proxy.type === "https" || proxy.type === "socks" || proxy.type === "socks4"
      ? proxy.type
      : "https";

  return {
    id: proxy.id ?? makeId("proxy"),
    name: String(proxy.name ?? proxy.host ?? "Proxy").trim() || "Proxy",
    type: normalizedType,
    host: String(proxy.host ?? "").trim(),
    port:
      Number(
        proxy.port ??
          (normalizedType === "http"
            ? 80
            : normalizedType === "https"
              ? 443
              : 1080)
      ) || (normalizedType === "http" ? 80 : normalizedType === "https" ? 443 : 1080),
    authEnabled,
    username: authEnabled ? String(proxy.username ?? "").trim() : "",
    password: authEnabled && proxy.password != null ? String(proxy.password) : null
  };
}

export function normalizeProxyCheck(check) {
  return {
    status: check?.status === "success" ? "success" : check?.status === "error" ? "error" : "idle",
    message: String(check?.message ?? ""),
    checkedAt: Number(check?.checkedAt ?? 0) || 0,
    directIp: String(check?.directIp ?? ""),
    proxyIp: String(check?.proxyIp ?? "")
  };
}

export function normalizeRule(rule) {
  const uniqueHosts = Array.from(new Set((rule.hosts ?? []).map(normalizeHost).filter(Boolean)));
  const matchHost = normalizeHost(rule.matchHost ?? uniqueHosts[0] ?? "");
  const pathPrefix = normalizePathPrefix(rule.pathPrefix);

  return {
    id: rule.id ?? makeId("rule"),
    label: String(rule.label ?? `${matchHost}${pathPrefix}` ?? "Unnamed rule").trim(),
    enabled: rule.enabled !== false,
    matchHost,
    pathPrefix,
    proxyId: rule.proxyId ?? null,
    hosts: uniqueHosts
  };
}

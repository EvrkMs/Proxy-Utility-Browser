import { getState, patchState, saveState, normalizeRule } from "./store.js";
import {
  findRuleByTarget, getMatchKey, normalizeHost, normalizePathPrefix, tryGetHostname, tryGetPathname
} from "../routing.js";

const tabContexts = new Map();
let cachedRules;
let matchesByContext = new WeakMap();

function isSameRuleHost(left, right) {
  return getMatchKey(left) === getMatchKey(right);
}

export async function findMatchingRule(tabId) {
  let context = tabContexts.get(tabId);
  if (!context) {
    // The extension may have started while this document was already open.
    context = {};
    tabContexts.set(tabId, context);
    const initial = context;
    initial.loading = browser.tabs.get(tabId).then(tab => {
      initial.siteHost = tryGetHostname(tab.url);
      initial.sitePath = tryGetPathname(tab.url);
    }).catch(() => {
      if (tabContexts.get(tabId) === initial) tabContexts.delete(tabId);
    }).finally(() => { delete initial.loading; });
  }
  if (context.loading) {
    await context.loading;
    context = tabContexts.get(tabId);
    if (!context) return null;
  }
  const rules = getState().rules;
  if (rules !== cachedRules) {
    matchesByContext = new WeakMap();
    cachedRules = rules;
  }
  if (!matchesByContext.has(context)) {
    matchesByContext.set(context, findRuleByTarget(rules, context.siteHost, context.sitePath));
  }
  return matchesByContext.get(context);
}

export function findMatchingRuleForUrl(url) {
  return findRuleByTarget(getState().rules, tryGetHostname(url), tryGetPathname(url));
}

export function onTabNavigated(tabId, url) {
  if (tabId < 0) return;
  const siteHost = tryGetHostname(url);
  const sitePath = tryGetPathname(url);
  tabContexts.set(tabId, { siteHost, sitePath });
}

export function onTabClosed(tabId) {
  tabContexts.delete(tabId);
  if (getState().tabProxyIds[tabId]) {
    const tabProxyIds = { ...getState().tabProxyIds };
    delete tabProxyIds[tabId];
    patchState({ tabProxyIds });
  }
}

export async function addRuleFromTab(url) {
  const host = tryGetHostname(url);
  if (!host) throw new Error("Current tab does not have a supported hostname.");
  await addManualRules([host]);
}

function addManualRuleTo(nextRules, value) {
  const trimmed = String(value ?? "").trim();
  const parsedHost = tryGetHostname(trimmed);
  const parsedPath = tryGetPathname(trimmed);
  const fallbackValue = trimmed.replace(/^[a-z]+:\/\//i, "").split(/[?#]/, 1)[0];
  const [rawHost = "", ...rawPathParts] = fallbackValue.split("/");
  const siteHost = parsedHost || normalizeHost(rawHost);
  const pathPrefix = parsedHost
    ? parsedPath
    : normalizePathPrefix(rawPathParts.length ? rawPathParts.join("/") : "");

  if (!siteHost) {
    throw new Error("Не удалось распознать сайт. Укажите домен или полный URL.");
  }

  const index = nextRules.findIndex(
    (rule) =>
      isSameRuleHost(rule.matchHost, siteHost) &&
      normalizePathPrefix(rule.pathPrefix) === pathPrefix
  );
  const label = `${getMatchKey(siteHost)}${pathPrefix}`;

  if (index >= 0) {
    const existing = nextRules[index];
    nextRules[index] = { ...existing, enabled: true };
  } else {
    nextRules.unshift(
      normalizeRule({
        label,
        matchHost: getMatchKey(siteHost),
        pathPrefix
      })
    );
  }

}

export async function addManualRules(values) {
  if (!values?.length) return;
  const rules = [...getState().rules];
  for (const value of values) addManualRuleTo(rules, value);
  patchState({ rules });
  await saveState();
}

export async function removeRule(ruleId) {
  patchState({
    rules: getState().rules.filter((rule) => rule.id !== ruleId)
  });

  await saveState();
}

export async function toggleRule(ruleId, enabled) {
  const state = getState();
  const rule = state.rules.find((item) => item.id === ruleId);

  if (!rule) {
    throw new Error("Rule not found.");
  }

  patchState({
    rules: state.rules.map((item) =>
      item.id === ruleId
        ? {
            ...item,
            enabled: Boolean(enabled)
          }
        : item
    )
  });

  await saveState();
}

export async function setRuleProxy(ruleId, proxyId) {
  const state = getState();
  const rule = state.rules.find((item) => item.id === ruleId);

  if (!rule) {
    throw new Error("Rule not found.");
  }

  patchState({
    rules: state.rules.map((item) =>
      item.id === ruleId
        ? {
            ...item,
            proxyId: proxyId ?? null
          }
        : item
    )
  });

  await saveState();
}

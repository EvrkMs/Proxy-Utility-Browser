import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { registerBrowserListeners, registerMessageListener } from "../src/background/Controller.js";
import { DEFAULT_STATE, getState, loadState, normalizeProxy, saveState, setState } from "../src/background/store.js";
import { buildProxyInfo, testProxy } from "../src/background/ProxyService.js";
import { resolveViewModel } from "../src/popup/state.js";

function event() {
  const listeners = new Set();
  return {
    addListener: fn => listeners.add(fn),
    removeListener: fn => listeners.delete(fn),
    emit: (...args) => Promise.all([...listeners].map(fn => fn(...args)))
  };
}

const profile = normalizeProxy({
  id: "p", type: "http", host: "proxy.example", port: 3128,
  username: "fixture", password: "session-fixture", authEnabled: true
});
const rule = { id: "r", enabled: true, matchHost: "app.example", pathPrefix: "/selected", proxyId: "p" };
let disk;
let tabId = 0;
let requestId = 0;
const tab = () => ++tabId;
const request = (overrides = {}) => ({
  tabId: tab(), requestId: String(++requestId), type: "main_frame",
  url: "https://app.example/selected", ...overrides
});
const first = async (e, ...args) => (await e.emit(...args))[0];
const route = req => first(browser.proxy.onRequest, req);
const auth = (req, overrides) => first(browser.webRequest.onAuthRequired, {
  ...req, isProxy: true, challenger: { host: "PROXY.example", port: 3128 }, ...overrides
});
const send = (type, payload) => first(browser.runtime.onMessage, { type, payload });

beforeEach(() => {
  disk = {};
  globalThis.browser = {
    i18n: { getMessage: key => key },
    tabs: { onUpdated: event(), onRemoved: event(), get: async () => ({ url: "about:blank" }) },
    proxy: { onRequest: event(), onError: event() },
    webRequest: Object.fromEntries(["onBeforeRequest", "onAuthRequired", "onBeforeRedirect",
      "onCompleted", "onErrorOccurred"].map(name => [name, event()])),
    runtime: { onMessage: event() },
    storage: { local: { get: async () => disk, set: async data => Object.assign(disk, structuredClone(data)) } }
  };
  setState({ ...structuredClone(DEFAULT_STATE), enabled: true, proxies: [profile], rules: [rule] });
  registerBrowserListeners(Promise.resolve());
  registerMessageListener(Promise.resolve());
});

test("credentials require the original request, proxy challenge, host and numeric port", async () => {
  const req = request();
  assert.deepEqual(await route(req), [buildProxyInfo(profile), null]);
  assert.deepEqual(await auth(req, { isProxy: false }), {});
  assert.deepEqual(await auth(req, { challenger: undefined }), {});
  assert.deepEqual(await auth(req, { challenger: { host: "other.example", port: 3128 } }), {});
  assert.deepEqual(await auth(req, { challenger: { host: profile.host, port: 80 } }), {});
  assert.deepEqual(await auth(request()), {});
  assert.deepEqual(await auth(req), { authCredentials: { username: profile.username, password: profile.password } });
  assert.deepEqual(await auth(req), {});
});

test("disabling, deleting or replacing a profile revokes outstanding credentials", async () => {
  const req = request();
  await route(req);
  await send("extension:setEnabled", { enabled: false });
  await send("extension:setEnabled", { enabled: true });
  assert.deepEqual(await auth(req), {});
  await route(req);
  setState({ ...getState(), proxies: [{ ...profile, password: "replacement" }] });
  assert.deepEqual(await auth(req), {});
  await route(req);
  await send("proxy:remove", { id: profile.id });
  assert.deepEqual(await auth(req), {});
});

test("a private navigation has a working route without shared or persistent history", async () => {
  const req = request({ incognito: true, url: "https://app.example/selected/private-only?value=private-only" });
  await route(req);
  const sub = request({ tabId: req.tabId, incognito: true, url: "https://cdn.example/", type: "script" });
  assert.deepEqual(await route(sub), [buildProxyInfo(profile), null]);
  assert.equal(getState().lastProxyDecision, null);
  assert.equal("tabHosts" in getState(), false);
  assert.deepEqual(await browser.webRequest.onBeforeRequest.emit(sub), []);
  await browser.tabs.onRemoved.emit(req.tabId);
  await saveState();
  assert.doesNotMatch(JSON.stringify(disk), /private-only|cdn\.example/);
});

test("tab selection overrides rules across sites and late requests, until cleared or closed", async () => {
  const pinned = { ...profile, id: "pinned", name: "Tab proxy", host: "pinned.example" };
  setState({ ...getState(), proxies: [profile, pinned] });
  const id = tab();
  const pin = proxyId => send("tab:setProxy", { tabId: id, proxyId });
  const here = (url, type = "main_frame") => request({ tabId: id, url, type });
  await pin(pinned.id);
  const expected = [buildProxyInfo(pinned), null];
  assert.deepEqual(await route(here("https://app.example/selected")), expected);
  assert.deepEqual(await route(here("https://another.example/")), expected);
  assert.deepEqual(await route(here("https://cdn.example/late", "xmlhttprequest")), expected);
  assert.deepEqual(await route(request({ url: "https://another.example/" })), { type: "direct" });
  assert.deepEqual(await route(request({ tabId: -1, type: "script" })), { type: "direct" });
  const vm = resolveViewModel(await send("state:get"), { id, url: "https://another.example/" });
  assert.equal(vm.tabProxyId, pinned.id);
  assert.equal(vm.activeProxyName, pinned.name);
  await send("extension:setEnabled", { enabled: false });
  assert.deepEqual(await route(here("https://another.example/")), { type: "direct" });
  assert.equal("tabProxyIds" in disk["proxy-browser-state"], false);
  await send("extension:setEnabled", { enabled: true });
  assert.deepEqual(await route(here("https://another.example/")), expected);
  await pin(null);
  assert.deepEqual(await route(here("https://app.example/selected")), [buildProxyInfo(profile), null]);
  await pin(pinned.id);
  await browser.tabs.onRemoved.emit(id);
  assert.deepEqual(getState().tabProxyIds, {});
  await pin(pinned.id);
  await send("proxy:remove", { id: pinned.id });
  assert.deepEqual(getState().tabProxyIds, {});
  await assert.rejects(pin(pinned.id));
});

test("legacy rule host lists are migrated to a single site without keeping observations", async () => {
  disk = { "proxy-browser-state": { rules: [{ id: "old", hosts: ["site.example", "old-cdn.example"] }] } };
  await loadState();
  assert.equal(getState().rules[0].matchHost, "site.example");
  assert.doesNotMatch(JSON.stringify(disk), /old-cdn|"hosts"/);
});

test("subresources follow the top-level URL, including history changes and existing tabs", async () => {
  const id = tab();
  const sub = request({ tabId: id, url: "https://app.example/selected", type: "script" });
  browser.tabs.get = async () => ({ url: "https://unrelated.example/" });
  assert.deepEqual(await route(sub), { type: "direct" });
  const navigate = url => browser.tabs.onUpdated.emit(id, { url }, { url });
  await navigate("https://app.example/selected");
  assert.deepEqual(await route(sub), [buildProxyInfo(profile), null]);
  await navigate("https://app.example/public");
  assert.deepEqual(await route(sub), { type: "direct" });
});

test("popup and routing select the most specific host, then path", async () => {
  const child = { ...rule, id: "child", matchHost: "team.app.example", pathPrefix: "", proxyId: "child" };
  const nested = { ...child, id: "nested", pathPrefix: "/selected", proxyId: "nested" };
  const profiles = [profile, ...[child, nested].map(r => ({ ...profile, id: r.id, host: r.id + ".example" }))];
  for (const rules of [[rule, child, nested], [nested, child, rule]]) {
    setState({ ...getState(), rules, proxies: profiles });
    const req = request({ url: "https://team.app.example/selected/work" });
    assert.equal((await route(req))[0].host, "nested.example");
    assert.equal(resolveViewModel(getState(), { id: req.tabId, url: req.url }).activeRuleId, nested.id);
  }
});

test("parallel subresources share one tab lookup and respond to rule edits", async t => {
  const id = tab();
  const pending = Promise.withResolvers();
  const lookup = t.mock.method(browser.tabs, "get", () => pending.promise);
  const resource = () => route(request({ tabId: id, type: "script", url: "https://cdn.example/" }));
  const routes = Promise.all([resource(), resource()]);
  pending.resolve({ url: "https://app.example/selected" });
  const proxied = [buildProxyInfo(profile), null];
  assert.deepEqual(await routes, [proxied, proxied]);
  assert.equal(lookup.mock.callCount(), 1);
  await send("rule:toggle", { id: rule.id, enabled: false });
  assert.deepEqual(await resource(), { type: "direct" });
  assert.equal(lookup.mock.callCount(), 1);
});

test("a template writes once and invalid input leaves existing rules untouched", async t => {
  const write = t.mock.method(browser.storage.local, "set");
  await send("rule:addTemplate", { values: ["example.test", "www.example.test", "other.test/path"] });
  assert.equal(write.mock.callCount(), 1);
  assert.equal(getState().rules.length, 3);
  const added = getState().rules.find(item => item.matchHost === "example.test");
  await send("rule:toggle", { id: added.id, enabled: false });
  await assert.rejects(send("rule:addTemplate", { values: ["example.test", ""] }));
  assert.equal(getState().rules.find(item => item.id === added.id).enabled, false);
  assert.equal(write.mock.callCount(), 2);
});

test("upgrade removes legacy history and passwords and keeps credentials for this session", async () => {
  disk = { "proxy-browser-state": { enabled: true, proxy: profile, tabContexts: { 8: { siteHost: "old.example" } },
    lastProxyDecision: { url: "https://old.example/" } } };
  await loadState();
  assert.equal(getState().proxies[0].password, profile.password);
  assert.doesNotMatch(JSON.stringify(disk), /password|session-fixture|old\.example/);
  await loadState();
  assert.equal(getState().proxies[0].password, null);
  const disabled = normalizeProxy({ ...profile, authEnabled: false });
  assert.equal(disabled.username, "");
  assert.equal(disabled.password, null);
  assert.equal(buildProxyInfo({ ...profile, type: "socks", password: null }).password, undefined);
});

test("startup routes a pending request even if legacy storage cleanup fails", async t => {
  const read = Promise.withResolvers();
  const writeError = new Error("storage write failed");
  const log = t.mock.method(console, "error", () => {});
  browser.storage.local.get = () => read.promise;
  browser.storage.local.set = async () => { throw writeError; };
  browser.proxy.onRequest = event();
  browser.runtime.onMessage = event();
  await import("../src/background/index.js");
  const pending = route(request());
  const popupState = send("state:get");
  read.resolve({ "proxy-browser-state": { enabled: true, proxies: [profile], rules: [rule] } });
  assert.deepEqual(await pending, [buildProxyInfo(profile), null]);
  assert.equal((await popupState).enabled, true);
  assert.equal(log.mock.calls[0].arguments[0], writeError);
});

test("draft test requires its own tab and the actual proxy response even without a direct IP", async t => {
  let actualHost = profile.host;
  setState({ ...getState(), enabled: false });
  t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    assert.ok(signal instanceof AbortSignal);
    throw new Error("direct path unavailable");
  });
  browser.tabs.create = async () => ({ id: tab() });
  browser.tabs.remove = async () => {};
  browser.tabs.executeScript = async () => ["192.0.2.1"];
  browser.tabs.update = async (id, { url }) => {
    const req = request({ tabId: id, url });
    assert.deepEqual(await route({ ...req, tabId: tab() }), { type: "direct" });
    assert.deepEqual(await route(req), [buildProxyInfo(profile), null]);
    assert.deepEqual(await auth(req, { isProxy: false }), {});
    assert.deepEqual(await auth(req), { authCredentials: { username: profile.username, password: profile.password } });
    await browser.tabs.onUpdated.emit(id, { status: "complete" }, { url });
    await browser.webRequest.onCompleted.emit({ ...req, statusCode: 200,
      proxyInfo: { ...buildProxyInfo(profile), host: actualHost } });
  };
  const draft = { ...profile, id: "draft" };
  const check = await testProxy(draft);
  assert.equal(check.status, "success", check.message);
  assert.equal(check.directIp, "");
  actualHost = "fallback.example";
  assert.equal((await testProxy(draft)).status, "error");
});

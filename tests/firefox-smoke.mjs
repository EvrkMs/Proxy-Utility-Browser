// Run with FIREFOX_BINARY pointing to a Firefox executable. web-ext creates a fresh profile.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import webExt from "web-ext";

const source = await fs.mkdtemp(join(tmpdir(), "proxy-utility-smoke-"));
const origin = "http://proxy-utility-smoke.invalid";
const page = "http://proxy-utility-page.invalid/";
const nextPage = "http://proxy-utility-next.invalid/";
const lateRequest = "http://proxy-utility-api.invalid/late";
const profile = {
  id: "smoke", type: "http", host: "127.0.0.1", authEnabled: true,
  username: "fixture", password: "fixture-only"
};
const result = Promise.withResolvers();
const displayedNewHost = Promise.withResolvers();
let authenticatedRequests = 0;
let routedPage = false;
let routedLateRequest = false;
const server = createServer(async (req, res) => {
  if (req.url === "/popup-host-updated") {
    displayedNewHost.resolve();
    res.end();
    return;
  }
  if (req.method === "POST" && req.url === "/result") {
    let body = "";
    for await (const part of req) body += part;
    res.end();
    result.resolve(JSON.parse(body));
    return;
  }
  if (new URL(req.url, origin).origin !== origin && ![page, nextPage, lateRequest].includes(req.url)) {
    res.writeHead(404).end();
    return;
  }
  const expected = Buffer.from(profile.username + ":" + profile.password).toString("base64");
  if (req.headers["proxy-authorization"] !== "Basic " + expected) {
    res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="fixture"' }).end();
    return;
  }
  authenticatedRequests++;
  if (req.url === page) routedPage = true;
  if (req.url === nextPage) {
    res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    res.end(`<script>onload = () => setTimeout(() => fetch(${JSON.stringify(lateRequest)}, {mode:"no-cors"}), 200)</script>`);
    return;
  }
  if (req.url === lateRequest) routedLateRequest = true;
  res.writeHead(200, { "Content-Type": "text/plain", "Cache-Control": "no-store" }).end("192.0.2.1");
});

let runner;
let timeout;
try {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  profile.port = server.address().port;
  for (const file of ["src", "_locales", "manifest.json"]) {
    await fs.cp(file, join(source, file), { recursive: true });
  }
  const service = join(source, "src/background/ProxyService.js");
  await fs.writeFile(service, (await fs.readFile(service, "utf8")).replace(
    '"https://api.ipify.org"', JSON.stringify(origin)
  ));
  // Drive the same selector the user operates, in a background copy of the popup.
  await fs.appendFile(join(source, "src/popup/popup.js"), `
    const select = document.getElementById("tab-proxy");
    const heading = document.getElementById("current-site");
    const headingObserver = new MutationObserver(() => {
      if (heading.textContent === ${JSON.stringify(new URL(nextPage).hostname)}) {
        headingObserver.disconnect();
        fetch("http://127.0.0.1:${profile.port}/popup-host-updated");
      }
    });
    headingObserver.observe(heading, {childList: true});
    let selected = false;
    const observer = new MutationObserver(() => {
      if (select.disabled || !select.querySelector('option[value="smoke"]')) return;
      if (!selected) {
        selected = true;
        select.value = "smoke";
        select.dispatchEvent(new Event("change"));
      } else if (select.value === "smoke") {
        observer.disconnect();
        browser.tabs.update(lastActiveTab.id, { url: ${JSON.stringify(nextPage)} });
      }
    });
    observer.observe(select, { childList: true, attributes: true });
  `);
  await fs.appendFile(join(source, "src/background/index.js"), `
    import { testProxy } from "./ProxyService.js";
    import { patchState } from "./store.js";
    ready.then(async () => {
      const profile = ${JSON.stringify(profile)};
      const check = await testProxy(profile);
      if (check.status !== "success") return check;
      const page = ${JSON.stringify(page)};
      patchState({
        enabled: true, proxies: [profile],
        rules: [{ enabled: true, matchHost: new URL(page).hostname, proxyId: profile.id }]
      });
      await new Promise((resolve, reject) => {
        browser.webRequest.onCompleted.addListener(details => {
          if (details.statusCode === 200 && details.proxyInfo?.port === profile.port) resolve();
          else reject(new Error("Unexpected route for ordinary tab"));
        }, {urls: [page], types: ["main_frame"]});
        browser.tabs.create({url: page, active: true}).catch(reject);
      });
      await new Promise((resolve, reject) => {
        browser.webRequest.onCompleted.addListener(details => {
          if (details.statusCode === 200 && details.proxyInfo?.port === profile.port) resolve();
          else reject(new Error("Unexpected route for pinned tab after navigation"));
        }, {urls: [${JSON.stringify(lateRequest)}]});
        browser.tabs.create({url: browser.runtime.getURL("src/popup/popup.html"), active: false}).catch(reject);
      });
      return check;
    })
      .catch(error => ({status: "error", message: error.message}))
      .then(check => fetch("http://127.0.0.1:${profile.port}/result", {
        method: "POST", body: JSON.stringify(check)
      }));
  `);
  runner = await webExt.cmd.run({
    sourceDir: source, firefox: process.env.FIREFOX_BINARY,
    args: ["-headless"], startUrl: ["about:blank"], noReload: true, noInput: true,
    pref: { "dom.security.https_first": false, "network.proxy.type": 0, "network.trr.mode": 5 }
  });
  const deadline = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error("Timed out waiting for Firefox routing or popup update")), 30000);
  });
  const [check] = await Promise.race([Promise.all([result.promise, displayedNewHost.promise]), deadline]);
  assert.equal(check.status, "success", check.message);
  assert.equal(check.proxyIp, "192.0.2.1");
  assert.ok(authenticatedRequests > 0);
  assert.ok(routedPage);
  assert.ok(routedLateRequest);
  console.log("Firefox verified the proxy, a site rule, and a popup-selected tab route across navigation and a late fetch.");
} finally {
  clearTimeout(timeout);
  await runner?.exit();
  server.closeAllConnections();
  server.close();
  const cleanupPath = await fs.realpath(source);
  assert.equal(dirname(cleanupPath), await fs.realpath(tmpdir()));
  await fs.rm(cleanupPath, { recursive: true, force: true });
}

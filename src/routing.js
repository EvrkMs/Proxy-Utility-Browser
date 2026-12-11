export function normalizeHost(hostname) {
  return String(hostname ?? "").trim().toLowerCase().replace(/\.$/, "");
}

export function tryGetHostname(url) {
  if (!url) {
    return "";
  }

  try {
    return normalizeHost(new URL(url).hostname);
  } catch {
    return "";
  }
}

export function tryGetPathname(url) {
  if (!url) {
    return "";
  }

  try {
    return normalizePathPrefix(new URL(url).pathname);
  } catch {
    return "";
  }
}

export function normalizePathPrefix(value) {
  const raw = String(value ?? "").trim();

  if (!raw || raw === "/") {
    return "";
  }

  let path = raw;

  if (/^[a-z][a-z\d+.-]*:/i.test(raw)) {
    try {
      path = new URL(raw).pathname || "/";
    } catch {
      path = raw;
    }
  }

  path = path.trim();

  if (!path.startsWith("/")) {
    path = `/${path}`;
  }

  return path.replace(/\/+$/, "") || "";
}

export function getMatchKey(hostname) {
  return normalizeHost(hostname).replace(/^www\./, "");
}

export function findRuleByTarget(rules, hostname, pathname = "") {
  const host = getMatchKey(hostname);
  if (!host) return null;
  const path = normalizePathPrefix(pathname);
  let best = null;
  let hostLength = -1;
  let pathLength = -1;
  for (const rule of rules) {
    if (!rule.enabled) continue;
    const key = getMatchKey(rule.matchHost);
    if (!key || (host !== key && !host.endsWith(`.${key}`))) continue;
    const prefix = normalizePathPrefix(rule.pathPrefix);
    if (prefix && path !== prefix && !path.startsWith(`${prefix}/`)) continue;
    if (key.length > hostLength || (key.length === hostLength && prefix.length > pathLength)) {
      best = rule;
      hostLength = key.length;
      pathLength = prefix.length;
    }
  }
  return best;
}

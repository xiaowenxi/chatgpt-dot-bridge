import { HttpsProxyAgent } from "https-proxy-agent";

function proxyVariable(env, name) {
  const lower = name.toLowerCase();
  return env[lower] || env[name] || env["MAGPIE_" + lower] || env["MAGPIE_" + name];
}

function bypassProxy(target, exclusions) {
  const host = target.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host)) return true;
  const port = target.port || (target.protocol === "wss:" ? "443" : "80");
  return exclusions.toLowerCase().split(/[,\s]+/).some(entry => {
    if (entry === "*") return true;
    const [, pattern, requiredPort] = entry.match(/^(.*?)(?::(\d+))?$/);
    if (requiredPort && requiredPort !== port) return false;
    if (pattern.startsWith("*.")) return host.endsWith(pattern.slice(1));
    if (pattern.startsWith(".")) return host.endsWith(pattern);
    return pattern === host;
  });
}

export function orbitProxy(url, env = process.env) {
  const target = new URL(url);
  if (bypassProxy(target, proxyVariable(env, "NO_PROXY") || "")) return null;
  const names = target.protocol === "wss:" || target.protocol === "https:"
    ? ["HTTPS_PROXY", "ALL_PROXY", "HTTP_PROXY"]
    : ["HTTP_PROXY", "ALL_PROXY"];
  const values = names.map(name => proxyVariable(env, name)).filter(Boolean);
  if (!values.length) return null;
  try {
    for (const value of values) {
      const proxy = new URL(value);
      if (!["http:", "https:"].includes(proxy.protocol)) continue;
      if (proxy.pathname !== "/" || proxy.search || proxy.hash) break;
      return proxy;
    }
  } catch {} // URL parser errors can include the full input, including credentials.
  throw new Error("Orbit 代理配置无效，请检查 HTTPS_PROXY、ALL_PROXY、HTTP_PROXY 或对应的 MAGPIE_ 变量");
}

export function orbitSocketOptions(url, headers) {
  const proxy = orbitProxy(url);
  if (!proxy) return process.versions.bun ? { headers, proxy: false } : { headers, agent: false };

  // Keep credentials out of the proxy URL logged by the agent in debug mode.
  const proxyHeaders = {};
  if (proxy.username || proxy.password) {
    const credentials = decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password);
    proxyHeaders["Proxy-Authorization"] = "Basic " + Buffer.from(credentials).toString("base64");
  }
  if (process.versions.bun) return { headers, proxy: { url: proxy.origin, headers: proxyHeaders } };
  return { headers, agent: new HttpsProxyAgent(proxy.origin, { headers: proxyHeaders }) };
}

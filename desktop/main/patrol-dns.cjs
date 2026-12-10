const https = require("node:https");
const { isIP } = require("node:net");

const cache = new Map();

function isBenchmarkIp(address) {
  return isIP(address) === 4 && /^198\.(18|19)\./.test(address);
}

// Bootstrap the resolver without relying on the intercepted system lookup.
// The hostname remains intact for SNI and normal certificate verification.
async function queryPublicDns(hostname, type, signal) {
  const params = new URLSearchParams({ name: hostname, type });
  const url = new URL("https://dns.alidns.com/resolve?" + params);
  const response = await new Promise((resolve, reject) => {
    https.get(url, {
      signal, agent: false, family: 4,
      lookup: (_name, _opts, cb) => cb(null, "223.5.5.5", 4),
    }, resolve).once("error", reject);
  });
  const chunks = [];
  let size = 0;
  try {
    if (response.statusCode !== 200) throw new Error("DNS service unavailable");
    for await (const chunk of response) {
      size += chunk.length;
      if (size > 65536) throw new Error("DNS response too large");
      chunks.push(chunk);
    }
    const result = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (result.Status !== 0 || result.TC) throw new Error("DNS resolution failed");
    const family = type === "A" ? 4 : 6;
    return (result.Answer || []).filter(r => r.type === (family === 4 ? 1 : 28))
      .map(r => ({ address: r.data, family, ttl: r.TTL }));
  } finally {
    response.destroy();
  }
}

async function resolvePatrolHost(host, lookup, blocked, signal, query = queryPublicDns) {
  const records = await lookup(host);
  if (!host.includes(".") || !records.some(r => isBenchmarkIp(r.address)) ||
      records.some(r => !isBenchmarkIp(r.address) && blocked(r.address))) return records;
  const cached = cache.get(host);
  if (cached && cached.until > Date.now()) return cached.addresses;
  const timeout = AbortSignal.timeout(3000);
  const budget = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const answers = await Promise.all(["A", "AAAA"].map(type => query(host, type, budget)));
  const addresses = answers.flat();
  if (addresses.some(r => isIP(r.address) !== r.family)) throw new Error("Invalid DNS record");
  const ttl = Math.min(300, ...addresses.map(r => Number(r.ttl)));
  if (addresses.length && ttl > 0 && addresses.every(r => !blocked(r.address))) {
    if (cache.size >= 256) cache.delete(cache.keys().next().value);
    cache.set(host, { until: Date.now() + ttl * 1000, addresses });
  }
  return addresses;
}

module.exports = { resolvePatrolHost, isBenchmarkIp };

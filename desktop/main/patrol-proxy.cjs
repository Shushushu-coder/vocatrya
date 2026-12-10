const http = require("node:http");
const net = require("node:net");

// Only destinations admitted by this render's onBeforeRequest may be dialled.
// Both Chromium and the upstream keep their original HTTPS handshake.
async function openPatrolProxy(approved) {
  const sockets = new Set();
  const track = socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    return socket;
  };
  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url); } catch { res.writeHead(400).end(); return; }
    const target = approved.get(url.origin);
    if (url.protocol !== "http:" || !target) { res.writeHead(403).end(); return; }
    const headers = { ...req.headers, host: url.host };
    delete headers["proxy-authorization"];
    delete headers["proxy-connection"];
    const upstream = http.request({
      hostname: target.address, port: url.port || 80, agent: false,
      path: url.pathname + url.search, method: req.method, headers,
    }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.pipe(res);
      response.on("error", () => res.destroy());
    });
    upstream.on("socket", track);
    upstream.on("error", () => res.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  server.on("connect", (req, downstream, head) => {
    let url;
    try { url = new URL("https://" + req.url); } catch { downstream.destroy(); return; }
    const target = approved.get(url.origin);
    if (!target || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      downstream.destroy();
      return;
    }
    const upstream = track(net.connect(Number(url.port || 443), target.address));
    downstream.on("close", () => upstream.destroy());
    downstream.on("error", () => upstream.destroy());
    upstream.on("error", () => downstream.destroy());
    upstream.on("close", () => downstream.destroy());
    upstream.on("connect", () => {
      downstream.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      downstream.pipe(upstream).pipe(downstream);
    });
  });
  server.on("connection", track);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: server.address().port,
    close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

module.exports = { openPatrolProxy };

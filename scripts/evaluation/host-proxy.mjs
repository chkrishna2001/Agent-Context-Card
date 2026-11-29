// Forward local HTTP requests to a LAN reverse proxy under a fixed Host name.
//
// The router at air.chirravuris.com sits behind a Cloudflare Tunnel, which
// returns 524 when an origin takes more than 100 seconds to start answering;
// long GLM requests hit that and abort a run. The same router is reachable on
// the LAN through Traefik, which routes by Host header, but Node's fetch (and
// so Pi) cannot override Host. This proxy listens on localhost and forwards
// each request unchanged except for Host, streaming the response back.
//
// Usage:
//   node scripts/evaluation/host-proxy.mjs --listen 8787 \
//     --target http://192.168.29.96 --host air.chirravuris.com

import http from "node:http";
import process from "node:process";

function parseArgs(argv) {
  const result = {};
  for (let index = 0; index < argv.length; index += 2)
    result[argv[index].replace(/^--/, "")] = argv[index + 1];
  return result;
}

const args = parseArgs(process.argv.slice(2));
if (!args.target || !args.host)
  throw new Error(
    "Usage: host-proxy.mjs --target <http://lan-host[:port]> --host <name> [--listen 8787]",
  );
const target = new URL(args.target);
const port = Number(args.listen ?? 8787);

http
  .createServer((request, response) => {
    const upstream = http.request(
      {
        hostname: target.hostname,
        port: target.port || 80,
        method: request.method,
        path: request.url,
        headers: { ...request.headers, host: args.host },
      },
      (reply) => {
        response.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(response);
      },
    );
    upstream.on("error", (error) => {
      if (!response.headersSent)
        response.writeHead(502, { "content-type": "text/plain" });
      response.end(`host-proxy upstream error: ${error.message}`);
    });
    request.pipe(upstream);
  })
  .listen(port, "127.0.0.1", () =>
    process.stdout.write(
      `host-proxy listening on http://127.0.0.1:${port} -> ${target.origin} (Host: ${args.host})\n`,
    ),
  );

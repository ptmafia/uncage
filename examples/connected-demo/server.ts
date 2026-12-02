import { createServer } from 'node:http';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachWebSocket, toNodeHandler } from '@uncage/hub/node';
import next from 'next';
import { CLIENT_IP_HEADER, publicUrl } from './lib/config.ts';
import { createDemoHub } from './lib/hub.ts';
import { publishDemo } from './lib/hub-registry.ts';
import { demoMode } from './lib/mode.ts';

const dev = process.env.NODE_ENV !== 'production';
const port = Number(process.env.PORT || 3200);
const host = process.env.HOST || '127.0.0.1';
const dir = dirname(fileURLToPath(import.meta.url));
const demo = await createDemoHub();
publishDemo(demo);
const hubHandler = toNodeHandler(demo.hub);
const server = createServer();
// Next installs its own upgrade listener. Keep it off the server carrying the agent WebSocket.
const app = next({ dev, dir, hostname: host, port, httpServer: createServer() });
await app.prepare();

const handle = app.getRequestHandler();
server.on('request', (req, res) => {
  const ipHeader = process.env.CLIENT_IP_HEADER?.toLowerCase();
  const forwarded = ipHeader ? req.headers[ipHeader] : undefined;
  req.headers[CLIENT_IP_HEADER] = (typeof forwarded === 'string' ? forwarded.split(',').at(-1)?.trim() : undefined) || req.socket.remoteAddress;
  hubHandler(req, res, () => {
    void handle(req, res).catch((error: unknown) => {
      console.error(error);
      if (!res.headersSent) res.statusCode = 500;
      res.end();
    });
  });
});

const faas = demoMode() === 'faas';
const detachWebSocket = faas ? undefined : await attachWebSocket(demo.hub, server);
const upgrade = dev ? app.getUpgradeHandler() : undefined;
server.on('upgrade', (req, socket, head) => {
  if (req.url?.split('?')[0] === `${demo.hub.basePath}/agent/ws`) {
    if (faas) socket.end('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  } else if (upgrade) {
    void upgrade(req, socket, head);
  } else {
    socket.destroy();
  }
});

const receipts = setInterval(() => {
  void demo.pollPushReceipts().catch((error: unknown) => console.error('Expo receipt sweep failed', error));
}, 15 * 60_000);
receipts.unref();

server.listen(port, host, () => console.log(`ready ${publicUrl()} (listening on http://${host}:${port}, ${faas ? 'HTTP' : 'HTTP + WebSocket'})`));

function stop(): void {
  clearInterval(receipts);
  setTimeout(() => process.exit(1), 10_000).unref();
  server.close();
  server.closeAllConnections();
  void Promise.allSettled([detachWebSocket?.(), demo.close(), app.close()]).then(() => process.exit(0));
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);

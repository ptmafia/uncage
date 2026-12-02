import { createServer, request } from 'node:http';

/** One public origin with browser traffic on one hub and all agent traffic on the other. */
export async function startNodeProxy(browserPort: number, agentPort: number) {
  const host = '127.0.0.1';
  let agentUpgraded = false;
  const server = createServer((req, res) => {
    const agentRequest = req.url?.startsWith('/uncage/agent/');
    const upstream = request({
      host, port: agentRequest ? agentPort : browserPort, path: req.url, method: req.method, headers: req.headers,
    }, (response) => {
      res.writeHead(response.statusCode ?? 502, [...response.rawHeaders, 'x-e2e-node', agentRequest ? 'agent' : 'browser']);
      response.pipe(res);
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });

  const tunnels = new Set<{ destroy(): void }>();
  server.on('upgrade', (req, socket, head) => {
    if (req.url?.split('?')[0] !== '/uncage/agent/ws') {
      socket.destroy();
      return;
    }
    const upstream = request({ host, port: agentPort, path: req.url, method: req.method, headers: req.headers });
    tunnels.add(socket).add(upstream);
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      tunnels.delete(socket);
      tunnels.delete(upstream);
      upstream.destroy();
    });
    upstream.on('response', () => socket.destroy());
    upstream.on('upgrade', (response, agentSocket, agentHead) => {
      agentUpgraded = true;
      tunnels.add(agentSocket);
      agentSocket.on('error', () => agentSocket.destroy());
      agentSocket.once('close', () => {
        tunnels.delete(agentSocket);
        socket.destroy();
      });
      socket.once('close', () => agentSocket.destroy());

      const headers = [];
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        headers.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`);
      }
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${headers.join('\r\n')}\r\n\r\n`);
      if (agentHead.length) socket.write(agentHead);
      if (head.length) agentSocket.write(head);
      socket.pipe(agentSocket).pipe(socket);
    });
    upstream.end();
  });

  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, host, resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No public proxy address');
  return {
    url: `http://${host}:${address.port}`,
    agentUpgraded: () => agentUpgraded,
    close: async () => {
      for (const tunnel of tunnels) tunnel.destroy();
      const closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closed;
    },
  };
}

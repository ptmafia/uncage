import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { attachWebSocket, toNodeHandler } from '@uncage/hub/node';
import { startHubHarness, type HubHarness, type HubHarnessOptions } from './hub-harness.js';

export type NodeHub = {
  harness: HubHarness;
  /** One http base URL per harness node, including the base path (`http://127.0.0.1:<port>/uncage`). */
  urls: string[];
  /** Destroys every open TCP socket of node `node` (default 0), upgraded WebSockets included. */
  dropConnections(node?: number): void;
  /** While offline, node `node` destroys every new connection at once (open ones are left alone). */
  setOffline(node: number, offline: boolean): void;
  /** TCP connections node `node` (default 0) accepted so far, refused ones included. */
  connections(node?: number): number;
  /** Detaches WebSocket, closes the servers (and their connections), then closes the harness. */
  close(): Promise<void>;
};

export type NodeHubServerOptions = {
  /** Serve the agent WebSocket on every node (default true). */
  webSocket?: boolean;
};

type Node = { server: Server; sockets: Set<Socket>; offline: boolean; connections: number; detach?: () => Promise<void> };

/**
 * Starts a hub harness and serves each of its nodes on a real `node:http` server on 127.0.0.1
 * (`toNodeHandler`, plus `attachWebSocket` unless `server.webSocket` is false), for transport tests.
 */
export async function startNodeHub(opts: HubHarnessOptions = {}, server: NodeHubServerOptions = {}): Promise<NodeHub> {
  const harness = await startHubHarness(opts);
  const nodes: Node[] = [];
  try {
    for (const hub of harness.hubs) {
      const handler = toNodeHandler(hub);
      const node: Node = { server: createServer((req, res) => handler(req, res)), sockets: new Set(), offline: false, connections: 0 };
      nodes.push(node);
      node.server.on('connection', (socket) => {
        node.connections++;
        if (node.offline) {
          socket.destroy();
          return;
        }
        node.sockets.add(socket);
        socket.once('close', () => node.sockets.delete(socket));
      });
      if (server.webSocket !== false) node.detach = await attachWebSocket(hub, node.server);
      await new Promise<void>((resolve, reject) => {
        node.server.once('error', reject);
        node.server.listen(0, '127.0.0.1', () => {
          node.server.off('error', reject);
          resolve();
        });
      });
    }
  } catch (e) {
    await closeNodes(nodes);
    await harness.close();
    throw e;
  }

  const nodeAt = (i: number): Node => {
    const node = nodes[i];
    if (!node) throw new Error(`startNodeHub: no node ${i} (have ${nodes.length})`);
    return node;
  };

  let closed: Promise<void> | undefined;
  return {
    harness,
    urls: nodes.map((n, i) => `http://127.0.0.1:${(n.server.address() as AddressInfo).port}${harness.hubs[i]!.basePath}`),
    dropConnections(i = 0) {
      for (const socket of nodeAt(i).sockets) socket.destroy();
    },
    setOffline(i, offline) {
      nodeAt(i).offline = offline;
    },
    connections: (i = 0) => nodeAt(i).connections,
    close: () =>
      (closed ??= (async () => {
        try {
          await closeNodes(nodes);
        } finally {
          await harness.close();
        }
      })()),
  };
}

async function closeNodes(nodes: Node[]): Promise<void> {
  await Promise.all(nodes.map((n) => n.detach?.()));
  await Promise.all(
    nodes.map(
      (n) =>
        new Promise<void>((resolve) => {
          if (!n.server.listening) return resolve();
          n.server.close(() => resolve());
          n.server.closeAllConnections();
          for (const socket of n.sockets) socket.destroy();
        }),
    ),
  );
}

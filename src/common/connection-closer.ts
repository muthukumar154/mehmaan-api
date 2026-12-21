import {
  Injectable,
  Logger,
  type BeforeApplicationShutdown,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { Server } from 'node:http';
import type { Socket } from 'node:net';

/** Requests get this long to finish. Under Docker's 10 seconds before it kills. */
export const CLOSE_GRACE_MS = 5_000;

/**
 * Lets a stopping server really stop. Closing an HTTP server waits for every
 * open connection, so one that never ends (a stuck request, a hot-reload
 * WebSocket) would keep the old process alive and block the next start.
 */
@Injectable()
export class ConnectionCloser implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(ConnectionCloser.name);
  private readonly sockets = new Set<Socket>();
  private server?: Server;
  graceMs = CLOSE_GRACE_MS;

  constructor(private readonly host: HttpAdapterHost) {}

  onApplicationBootstrap(): void {
    // Scripts and evals start the app without a server.
    this.server = this.host.httpAdapter?.getHttpServer() as Server | undefined;
    this.server?.on('connection', (socket: Socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
  }

  beforeApplicationShutdown(): void {
    // A browser keeps a finished connection open for seconds, for its next request.
    setInterval(() => this.server?.closeIdleConnections(), 100).unref();
    setTimeout(() => {
      if (!this.sockets.size) return;
      this.logger.warn(`Closing ${this.sockets.size} connection(s) still open at shutdown.`);
      for (const socket of this.sockets) socket.destroy();
    }, this.graceMs).unref();
  }
}

import { request as httpRequest, type IncomingMessage, type Server } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex } from 'node:stream';
import type { NextFunction, Request, Response } from 'express';

/**
 * Forwards the guest booking page and its Next.js assets to the web app.
 *
 * In development the only public URL is the API's ngrok domain, so a guest's
 * phone opening `/book/<token>` must reach the web app through here. The page
 * calls the API on the same origin, so no CORS is involved. In production the
 * web app serves `/book` on its own domain and this stays off (WEB_PROXY).
 *
 * Plain node:http on purpose: a dependency for a dev-only pass-through is not
 * worth it. It streams bodies both ways and does not buffer.
 */

/** Paths the booking page needs: the page, Next.js bundles/dev overlay, static brand files. */
const PROXIED_PATHS = /^\/(?:book(?:\/|$)|_next\/|__nextjs|brand\/|icon\.svg$|favicon\.ico$)/;

export function isProxiedPath(path: string): boolean {
  return PROXIED_PATHS.test(path);
}

export function webProxyMiddleware(target: string) {
  const base = new URL(target);
  const send = base.protocol === 'https:' ? httpsRequest : httpRequest;

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!isProxiedPath(req.path)) return next();

    const upstream = send(
      {
        protocol: base.protocol,
        hostname: base.hostname,
        port: base.port,
        method: req.method,
        path: req.originalUrl,
        headers: forwardedHeaders(req, base),
      },
      (response: IncomingMessage) => {
        res.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(res);
      },
    );
    upstream.on('error', (error: Error) => {
      if (res.headersSent) return res.end();
      res
        .status(502)
        .type('text/plain')
        .send(`The web app is not reachable at ${base.origin} (${error.message}).`);
    });
    req.pipe(upstream);
  };
}

/** Next.js dev keeps a WebSocket for hot reload; forward those upgrades too. */
export function proxyWebSocketUpgrades(server: Server, target: string): void {
  const base = new URL(target);
  const send = base.protocol === 'https:' ? httpsRequest : httpRequest;

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const path = req.url ?? '/';
    if (!path.startsWith('/_next/')) return;

    const upstream = send({
      protocol: base.protocol,
      hostname: base.hostname,
      port: base.port,
      method: req.method,
      path,
      headers: { ...req.headers, host: base.host },
    });
    upstream.on('upgrade', (response, upstreamSocket, upstreamHead) => {
      const lines = [`HTTP/1.1 ${response.statusCode} ${response.statusMessage}`];
      for (let i = 0; i < response.rawHeaders.length; i += 2) {
        lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(socket).pipe(upstreamSocket);
      upstreamSocket.on('error', () => socket.destroy());
      socket.on('error', () => upstreamSocket.destroy());
    });
    upstream.on('error', () => socket.destroy());
    upstream.end();
  });
}

function forwardedHeaders(req: Request, base: URL): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers[name] = value;
  }
  headers.host = base.host;
  headers['x-forwarded-host'] = req.headers.host ?? '';
  headers['x-forwarded-proto'] = req.protocol;
  return headers;
}

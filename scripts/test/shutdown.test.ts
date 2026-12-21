import 'reflect-metadata';
import { request, type IncomingMessage } from 'node:http';
import type { AddressInfo, Server } from 'node:net';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Controller, Get, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ConnectionCloser } from '../../src/common/connection-closer';
import { RealtimeModule } from '../../src/realtime/realtime.module';

@Controller('stuck')
class StuckController {
  @Get()
  never(): Promise<void> {
    return new Promise(() => undefined);
  }
}

@Module({ imports: [RealtimeModule], controllers: [StuckController] })
class TestApp {}

async function start(graceMs: number) {
  const app = await NestFactory.create(TestApp, { logger: false });
  app.use((req: { hotel?: unknown }, _res: unknown, next: () => void) => {
    req.hotel = { id: 's1' };
    next();
  });
  app.get(ConnectionCloser, { strict: false }).graceMs = graceMs;
  await app.listen(0, '127.0.0.1');
  const { port } = (app.getHttpServer() as Server).address() as AddressInfo;
  return { app, port };
}

/** Milliseconds to close; fails instead of hanging the test run. */
async function closing(app: { close(): Promise<void> }): Promise<number> {
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('the server did not close')), 8_000);
  });
  await Promise.race([app.close(), late]).finally(() => clearTimeout(timer));
  return Date.now() - started;
}

void test('an open staff inbox does not keep a stopping server alive', async () => {
  // The grace is longer than the limit: the stream itself has to end.
  const { app, port } = await start(60_000);
  const stream = await new Promise<IncomingMessage>((resolve, reject) => {
    request({ port, host: '127.0.0.1', path: '/api/hotels/rebel/events' }, resolve)
      .on('error', reject)
      .end();
  });
  assert.match(stream.headers['content-type'] ?? '', /event-stream/);
  const ended = new Promise((resolve) => stream.on('close', resolve));
  stream.resume();
  assert.ok((await closing(app)) < 2_000);
  await ended;
});

void test('a request that never finishes is cut after the grace time', async () => {
  const { app, port } = await start(300);
  const cut = new Promise((resolve) => {
    request({ port, host: '127.0.0.1', path: '/stuck' }).on('error', resolve).end();
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok((await closing(app)) >= 250);
  await cut;
});

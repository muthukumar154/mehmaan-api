// Dev launcher: runs the API in watch mode and, when NGROK_DOMAIN is set, an
// ngrok tunnel to it so Meta's WhatsApp/Instagram webhooks reach this machine.
// Stopping this process (Ctrl+C) stops both. Plain Node, no extra dependencies.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { config } from 'dotenv';

// `.env.dev` wins over `.env`, so a developer can have an own database. Servers
// that share one also share its job queue and answer each other's messages.
config({ path: ['.env.dev', '.env'].filter((file) => existsSync(file)), quiet: true });

const require = createRequire(import.meta.url);
const port = process.env.PORT || '3000';
const domain = process.argv.includes('--no-tunnel') ? '' : process.env.NGROK_DOMAIN?.trim();

function ngrokBinary() {
  if (process.env.NGROK_BIN) return process.env.NGROK_BIN;
  // The Windows installer puts it here without adding it to every shell's PATH.
  const local = process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'ngrok', 'ngrok.exe');
  return local && existsSync(local) ? local : 'ngrok';
}

const database = process.env.MONGODB_URL?.split('?')[0].split('/')[3] || '(not set)';
console.log(`[dev] MongoDB database: ${database}`);

const children = [];
let stopping = false;

// The Nest CLI runs the API as its own child. On Windows, kill() ends only the
// CLI at once, which can leave the API running and holding Prisma's engine DLL
// in dist, so the next start fails with EPERM. Stop the whole tree there.
function stop(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const result = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    if (!result.error) return;
  }
  child.kill();
}

function stopAll(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) stop(child);
  setTimeout(() => process.exit(code), 500);
}
process.on('SIGINT', () => stopAll(0));
process.on('SIGTERM', () => stopAll(0));
// Closing the terminal window.
process.on('SIGHUP', () => stopAll(0));

if (domain) {
  const ngrok = spawn(
    ngrokBinary(),
    ['http', port, `--url=${domain}`, '--log=stdout', '--log-level=warn'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  children.push(ngrok);
  console.log(`[tunnel] https://${domain} -> http://localhost:${port}`);
  const relay = (chunk) => {
    for (const line of chunk.toString().split(/\r?\n/).filter(Boolean))
      console.log(`[tunnel] ${line}`);
  };
  ngrok.stdout.on('data', relay);
  ngrok.stderr.on('data', relay);
  ngrok.on('error', (error) => console.error(`[tunnel] could not start ngrok: ${error.message}`));
  ngrok.on('exit', (code) => {
    // The API keeps running: webhooks stop, but the inbox and evals still work.
    if (!stopping)
      console.error(
        `[tunnel] ngrok exited (code ${code}). Webhooks will not arrive until it is restarted.`,
      );
  });
} else {
  console.log('[tunnel] Starting the API without a tunnel.');
}

const api = spawn(
  process.execPath,
  [require.resolve('@nestjs/cli/bin/nest.js'), 'start', '--watch'],
  {
    stdio: 'inherit',
    // The guest booking page (/book) is served through the API's public domain.
    // Webhook and media links use the tunnel's address while it runs (see appBaseUrl).
    env: {
      ...process.env,
      WEB_PROXY: process.env.WEB_PROXY ?? 'true',
      PUBLIC_TUNNEL_URL: domain ? `https://${domain}` : '',
    },
  },
);
children.push(api);
api.on('exit', (code) => stopAll(code ?? 0));

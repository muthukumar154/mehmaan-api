/**
 * Small helpers shared by the Meta admin scripts (WhatsApp and Instagram
 * webhook setup). No app imports, so the scripts stay runnable without Mongo.
 */

export function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1]?.trim() : undefined;
}

export function hasFlag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

/** Accepts a bare tunnel/base URL and appends the webhook path when missing. */
export function resolveCallbackUrl(raw: string, webhookPath: string): string {
  const url = new URL(raw.trim());
  if (url.protocol !== 'https:') throw new Error(`Meta requires an https callback URL: ${raw}`);
  if (!url.pathname.replace(/\/+$/, '').endsWith(webhookPath)) {
    url.pathname = url.pathname.replace(/\/+$/, '') + webhookPath;
  }
  return url.toString().replace(/\/+$/, '');
}

interface GraphError {
  error?: { message?: string; code?: number; error_subcode?: number };
}

export async function graph<T>(
  method: 'GET' | 'POST' | 'DELETE',
  url: string,
  params: Record<string, string>,
  bearer?: string,
): Promise<T> {
  const body = new URLSearchParams(params);
  const query = body.toString();
  const response = await fetch(method !== 'POST' && query ? `${url}?${query}` : url, {
    method,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
    },
    body: method === 'POST' ? body : undefined,
  });
  const payload = (await response.json().catch(() => ({}))) as T & GraphError;
  if (!response.ok || payload.error) {
    const e = payload.error;
    throw new Error(
      `${method} ${url.replace(/access_token=[^&]+/, 'access_token=***')} → ${response.status}: ` +
        `${e?.message ?? response.statusText}${e?.code ? ` (code ${e.code})` : ''}`,
    );
  }
  return payload;
}

/**
 * Performs Meta's GET handshake against the callback URL ourselves, so a dead
 * tunnel or mismatched verify token fails with a clear message.
 */
export async function preflight(
  callbackUrl: string,
  verifyToken: string,
  tokenEnvName: string,
): Promise<void> {
  const challenge = `mehmaan-${Date.now()}`;
  const url = new URL(callbackUrl);
  url.searchParams.set('hub.mode', 'subscribe');
  url.searchParams.set('hub.verify_token', verifyToken);
  url.searchParams.set('hub.challenge', challenge);

  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(15_000) });
  } catch (error) {
    throw new Error(
      `Could not reach ${callbackUrl} (${error instanceof Error ? error.message : String(error)}). ` +
        'Is the API running and the tunnel up?',
    );
  }
  const text = await response.text();
  if (response.status === 403) {
    throw new Error(
      'Server rejected the verify token (403). The running API must use the same ' +
        `${tokenEnvName} as this .env — restart it after editing .env.`,
    );
  }
  if (!response.ok || text !== challenge) {
    throw new Error(
      `Handshake failed: HTTP ${response.status}, expected "${challenge}", got "${text.slice(0, 120)}".`,
    );
  }
  console.log(`✓ preflight handshake ok (${callbackUrl})`);
}

interface Subscription {
  object: string;
  callback_url: string;
  active: boolean;
  fields: Array<{ name: string; version?: string } | string>;
}

/** Prints the app-level webhook subscription for one object type. */
export async function printSubscription(input: {
  base: string;
  appId: string;
  appToken: string;
  object: string;
  fields: string[];
}): Promise<void> {
  const { data } = await graph<{ data: Subscription[] }>(
    'GET',
    `${input.base}/${input.appId}/subscriptions`,
    { access_token: input.appToken },
  );
  const subscription = data.find((s) => s.object === input.object);
  if (!subscription) {
    console.log(`No ${input.object} subscription on this app yet.`);
    return;
  }
  const fields = subscription.fields.map((f) => (typeof f === 'string' ? f : f.name));
  console.log(`callback URL: ${subscription.callback_url}`);
  console.log(`active:       ${subscription.active}`);
  console.log(`fields:       ${fields.join(', ') || '(none)'}`);
  const missing = input.fields.filter((f) => !fields.includes(f));
  if (missing.length) console.log(`⚠ not subscribed to: ${missing.join(', ')}`);
}

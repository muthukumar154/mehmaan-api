import { BadRequestException, HttpException, HttpStatus, Injectable } from '@nestjs/common';
import type { Row } from './mapping';

export interface SupabaseConnection {
  url: string;
  table: string;
  key: string;
}

/** Reads a client's Supabase table. Read only: it never writes there. */
export interface SupabaseSource {
  /** One page of rows, ordered by `orderBy` when given. */
  rows(
    connection: SupabaseConnection,
    from: number,
    count: number,
    orderBy?: string | null,
  ): Promise<Row[]>;
}

export const SUPABASE_SOURCE = Symbol('SUPABASE_SOURCE');

export const PAGE_SIZE = 1_000;
export const MAX_ROWS = 20_000;
const TIMEOUT_MS = 15_000;

const PROJECT_URL = /^https:\/\/([a-z0-9]{10,40})\.supabase\.co\/?$/;
const NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;

/** The project URL as `https://<ref>.supabase.co`, or a message saying what's wrong. */
export function checkProjectUrl(url: string): string {
  const clean = url.trim().replace(/\/+$/, '');
  if (!PROJECT_URL.test(`${clean}/`) && !PROJECT_URL.test(clean)) {
    throw new BadRequestException(
      'Use the project URL from Supabase → Project Settings → API, like https://abcd1234efgh.supabase.co',
    );
  }
  return clean;
}

export function checkName(name: string, what: string): string {
  const clean = name.trim();
  if (!NAME.test(clean)) {
    throw new BadRequestException(`${what} must be letters, digits and _, like properties.`);
  }
  return clean;
}

/** PostgREST over fetch, so no Supabase SDK is needed. */
@Injectable()
export class RestSupabaseSource implements SupabaseSource {
  async rows(
    connection: SupabaseConnection,
    from: number,
    count: number,
    orderBy?: string | null,
  ): Promise<Row[]> {
    const url = new URL(
      `${checkProjectUrl(connection.url)}/rest/v1/${checkName(connection.table, 'The table')}`,
    );
    url.searchParams.set('select', '*');
    if (orderBy) url.searchParams.set('order', `${checkName(orderBy, 'The id column')}.asc`);
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'GET',
        headers: {
          apikey: connection.key,
          // Legacy service_role keys are JWTs and go here too; the new
          // sb_secret_… keys are refused as a Bearer token.
          ...(connection.key.startsWith('eyJ')
            ? { Authorization: `Bearer ${connection.key}` }
            : {}),
          Accept: 'application/json',
          'Range-Unit': 'items',
          Range: `${from}-${from + count - 1}`,
        },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new HttpException(
        `Supabase could not be reached: ${(error as Error).message}`,
        HttpStatus.BAD_GATEWAY,
      );
    }
    // 416: asked past the last row.
    if (response.status === 416) return [];
    if (!response.ok) throw failure(response.status, await response.text().catch(() => ''));
    const body = await response.json();
    if (!Array.isArray(body))
      throw new HttpException('Supabase sent something other than rows.', HttpStatus.BAD_GATEWAY);
    return body.filter(
      (row): row is Row => Boolean(row) && typeof row === 'object' && !Array.isArray(row),
    );
  }
}

/** Supabase's answer as something the owner can act on. Never echoes the key. */
function failure(status: number, body: string): HttpException {
  let message = '';
  try {
    const said = (JSON.parse(body) as { message?: unknown }).message;
    message = typeof said === 'string' ? said : '';
  } catch {
    message = body.slice(0, 200);
  }
  if (status === 401 || status === 403) {
    return new HttpException(
      'Supabase refused the key. Paste a secret key (sb_secret_…) from Project Settings → API Keys.',
      HttpStatus.CONFLICT,
    );
  }
  if (status === 404 || /does not exist|could not find/i.test(message)) {
    return new HttpException(
      'That table was not found in this Supabase project.',
      HttpStatus.NOT_FOUND,
    );
  }
  if (/column .* does not exist/i.test(message)) {
    return new HttpException('The id column was not found in the table.', HttpStatus.BAD_REQUEST);
  }
  return new HttpException(
    `Supabase answered ${status}: ${message}`.trim(),
    HttpStatus.BAD_GATEWAY,
  );
}

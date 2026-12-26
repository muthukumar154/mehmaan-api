import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '../config/config.service';

/** A failed lookup is tried again after this long. */
const RETRY_MS = 5 * 60_000;

/**
 * Links into the Langfuse web app, for platform admins. The project id a link
 * needs is looked up once from the API keys. Never throws: without keys, or
 * while Langfuse cannot be reached, there is no link.
 */
@Injectable()
export class LangfuseLinksService {
  private readonly logger = new Logger(LangfuseLinksService.name);
  private project: Promise<string | null> | null = null;
  private failedAt = 0;

  constructor(private readonly config: ConfigService) {}

  /** The page listing one session's traces, or null. */
  async sessionUrl(sessionId: string): Promise<string | null> {
    const project = await this.projectId();
    if (!project) return null;
    return `${this.baseUrl()}/project/${project}/sessions/${encodeURIComponent(sessionId)}`;
  }

  private baseUrl(): string {
    return (this.config.langfuseBaseUrl ?? 'https://cloud.langfuse.com').replace(/\/+$/, '');
  }

  private projectId(): Promise<string | null> {
    if (this.project && !(this.failedAt && Date.now() - this.failedAt >= RETRY_MS)) {
      return this.project;
    }
    this.failedAt = 0;
    this.project = this.lookUp().then((id) => {
      if (!id) this.failedAt = Date.now();
      return id;
    });
    return this.project;
  }

  private async lookUp(): Promise<string | null> {
    const publicKey = this.config.langfusePublicKey;
    const secretKey = this.config.langfuseSecretKey;
    if (!publicKey || !secretKey) return null;
    try {
      const response = await fetch(`${this.baseUrl()}/api/public/projects`, {
        headers: {
          authorization: `Basic ${Buffer.from(`${publicKey}:${secretKey}`).toString('base64')}`,
        },
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) throw new Error(`Langfuse answered ${response.status}`);
      const body = (await response.json()) as { data?: Array<{ id?: string }> };
      return body.data?.[0]?.id ?? null;
    } catch (error) {
      this.logger.warn(`Langfuse project not found: ${(error as Error).message}`);
      return null;
    }
  }
}

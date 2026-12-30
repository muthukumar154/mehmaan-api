import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import type { Hotel } from '../generated/prisma-mongo';
import { ConfigService } from '../config/config.service';
import { industryOf } from './industry';
import { HotelRepository } from '../prisma/mongo/repositories/hotel.repository';
import { HotelSecretService } from './hotel-secret.service';
import { MetaAppService, type MetaAppCredentials } from './meta-app.service';
import { MetaGraph, MetaGraphError } from './meta-graph';

/**
 * Connects a hotel's WhatsApp number or Instagram account to its Meta app
 * from the admin console, doing what `pnpm wa:* / ig:*` do on the command line.
 *
 * A pasted token is checked with Meta before anything is stored: a wrong
 * token or id never replaces a working one. Every result is a list of checks
 * the admin can read ("token ok", "number subscribed", "webhook points here").
 */

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';

export interface ConnectionCheck {
  key: string;
  label: string;
  status: CheckStatus;
  detail: string;
  /** Webhook check: the callback URL Meta has registered, when any. */
  value?: string | null;
  /** Webhook check: the events the app webhook is subscribed to. */
  fields?: string[];
}

export interface ChannelConnection {
  channel: 'whatsapp' | 'instagram';
  /** True when nothing failed (warnings allowed). */
  ok: boolean;
  checks: ConnectionCheck[];
  account: { id: string; name: string | null; detail: string | null } | null;
  /** Instagram: accounts the token covers, when one must be picked. */
  choices?: Array<{ id: string; username: string | null }>;
}

export const WEBHOOK_PATHS = {
  whatsapp: '/api/webhooks/whatsapp',
  instagram: '/api/webhooks/instagram',
} as const;

/**
 * A business's webhook address: the channel path plus its slug, so Meta's dashboard
 * shows whose it is. Meta keeps one webhook per app, and events are still routed by
 * the number or account they are for, so any business's address on the app works.
 */
export function webhookUrl(base: string, channel: 'whatsapp' | 'instagram', slug: string): string {
  return `${base.replace(/\/+$/, '')}${WEBHOOK_PATHS[channel]}/${encodeURIComponent(slug)}`;
}

const APP_OBJECT = { whatsapp: 'whatsapp_business_account', instagram: 'instagram' } as const;
const IG_SCOPES = ['instagram_basic', 'instagram_manage_messages'];
/** Shops answer questions under their posts; hotels do not need it. */
const IG_COMMENT_SCOPE = 'instagram_manage_comments';
/** Shops post product photos from the Posts page. */
const IG_PUBLISH_SCOPE = 'instagram_content_publish';

interface PhoneInfo {
  id?: string;
  display_phone_number?: string;
  verified_name?: string;
  quality_rating?: string;
}

interface SubscribedApps {
  data?: Array<{
    id?: string;
    subscribed_fields?: string[];
    whatsapp_business_api_data?: { id?: string; name?: string };
  }>;
}

interface AppSubscriptions {
  data?: Array<{
    object: string;
    callback_url?: string;
    active?: boolean;
    fields?: Array<{ name: string } | string>;
  }>;
}

interface DebugToken {
  data?: {
    is_valid?: boolean;
    expires_at?: number;
    scopes?: string[];
    error?: { message?: string };
  };
}

/** Instagram webhook fields: DMs, and the postbacks card buttons send. */
const INSTAGRAM_FIELDS = ['messages', 'messaging_postbacks'];
const instagramFields = (hotel: Hotel) =>
  industryOf(hotel) === 'retail' ? [...INSTAGRAM_FIELDS, 'comments'] : INSTAGRAM_FIELDS;

/**
 * Every event an app webhook may be subscribed to from the dashboard, as Meta's
 * App Dashboard lists them (WhatsApp Business Account; Instagram). Messages
 * are always on: without them nothing reaches the assistant.
 */
export const WEBHOOK_FIELDS = {
  whatsapp: [
    'messages',
    'account_alerts',
    'account_review_update',
    'account_settings_update',
    'account_update',
    'automatic_events',
    'business_capability_update',
    'business_status_update',
    'business_username_updates',
    'calls',
    'flows',
    'group_lifecycle_update',
    'group_participants_update',
    'group_settings_update',
    'group_status_update',
    'history',
    'message_echoes',
    'message_template_components_update',
    'message_template_optimization_spec_update',
    'message_template_quality_update',
    'message_template_status_update',
    'messaging_handovers',
    'partner_solutions',
    'payment_configuration_update',
    'payment_events',
    'phone_number_name_update',
    'phone_number_quality_update',
    'security',
    'smb_app_state_sync',
    'smb_message_echoes',
    'standby',
    'template_category_update',
    'template_correct_category_detection',
    'tracking_events',
    'user_preferences',
  ],
  instagram: [
    'messages',
    'messaging_postbacks',
    'comments',
    'live_comments',
    'mentions',
    'message_edit',
    'message_reactions',
    'messaging_handover',
    'messaging_referral',
    'messaging_seen',
    'standby',
    'story_insights',
  ],
} as const;

/** A webhook field name as Meta spells them; new ones Meta adds are allowed too. */
export const WEBHOOK_FIELD_NAME = /^[a-z][a-z0-9_]{1,63}$/;

/** What the assistant needs on each channel; kept when Meta refuses the rest. */
const ESSENTIAL_FIELDS = { whatsapp: ['messages'], instagram: INSTAGRAM_FIELDS };

/**
 * What to subscribe. Chosen: those events (messages always). Not chosen: what
 * Meta already has plus everything this business uses, so a plain save never
 * drops an event someone turned on in Meta's dashboard.
 */
export function webhookFields(
  channel: 'whatsapp' | 'instagram',
  hotel: Hotel,
  chosen?: readonly string[] | null,
  saved: readonly string[] = [],
): string[] {
  const known: readonly string[] = WEBHOOK_FIELDS[channel];
  const defaults = channel === 'instagram' ? instagramFields(hotel) : ['messages'];
  const wanted = new Set(chosen ?? [...defaults, ...saved]);
  wanted.add('messages');
  // Known events in Meta's order, then any others already saved with Meta.
  const allowed = [...known, ...saved.filter((field) => !known.includes(field))];
  return allowed.filter((field) => wanted.has(field) && WEBHOOK_FIELD_NAME.test(field));
}

@Injectable()
export class MetaConnectService {
  private readonly logger = new Logger(MetaConnectService.name);

  constructor(
    private readonly graph: MetaGraph,
    private readonly secrets: HotelSecretService,
    private readonly hotels: HotelRepository,
    private readonly config: ConfigService,
    private readonly app: MetaAppService,
  ) {}

  /** Asks Meta whether the id and secret belong together; returns the app's name. */
  async verifyApp(app: MetaAppCredentials): Promise<string | null> {
    try {
      const found = await this.graph.request<{ name?: string }>(
        'GET',
        `${this.waBase}/${app.id}`,
        { fields: 'id,name' },
        `${app.id}|${app.secret}`,
      );
      return found.name ?? null;
    } catch (error) {
      throw new BadRequestException(`Meta rejected the app id or secret: ${message(error)}`);
    }
  }

  // ── WhatsApp ─────────────────────────────────────────────────────────

  async connectWhatsApp(
    hotel: Hotel,
    input: { token?: string | null; phoneNumberId: string; businessAccountId?: string | null },
  ): Promise<ChannelConnection> {
    const stored = await this.secrets.whatsApp(hotel.id);
    const token = input.token?.trim() || stored?.token;
    if (!token) throw new BadRequestException('Paste the WhatsApp access token.');
    const phoneNumberId = input.phoneNumberId.trim();
    const businessAccountId = input.businessAccountId?.trim() || stored?.businessAccountId || null;

    const owner = await this.hotels.findIdByChannelField(
      'channel.whatsappPhoneNumberId',
      phoneNumberId,
    );
    if (owner && owner !== hotel.id) {
      throw new ConflictException('This WhatsApp number is already connected to another hotel.');
    }

    // Checked before storing: a bad token must not replace a working one.
    let phone: PhoneInfo;
    try {
      phone = await this.graph.request<PhoneInfo>(
        'GET',
        `${this.waBase}/${phoneNumberId}`,
        { fields: 'display_phone_number,verified_name,quality_rating' },
        token,
      );
    } catch (error) {
      throw new BadRequestException(
        `Meta rejected the token or phone number id: ${message(error)}`,
      );
    }

    if (businessAccountId) {
      try {
        await this.graph.request(
          'POST',
          `${this.waBase}/${businessAccountId}/subscribed_apps`,
          {},
          token,
        );
      } catch (error) {
        throw new BadRequestException(
          `Could not subscribe the WhatsApp business account to the app: ${message(error)}`,
        );
      }
    }

    await this.secrets.setWhatsApp({ hotelId: hotel.id, token, businessAccountId });
    const updated = await this.hotels.update(hotel.id, {
      channel: {
        ...hotel.channel,
        whatsappEnabled: true,
        whatsappPhoneNumberId: phoneNumberId,
        whatsappDisplayName: hotel.channel.whatsappDisplayName || phone.verified_name || null,
      },
    });
    return this.whatsAppStatus(updated);
  }

  async whatsAppStatus(hotel: Hotel): Promise<ChannelConnection> {
    const checks: ConnectionCheck[] = [];
    const credentials = await this.secrets.whatsApp(hotel.id);
    const phoneNumberId = hotel.channel.whatsappPhoneNumberId;
    let account: ChannelConnection['account'] = null;

    if (!credentials || !phoneNumberId) {
      checks.push(
        !credentials
          ? fail('token', 'Token', 'No access token is saved. Paste one, then save.')
          : fail(
              'number',
              'Phone number id',
              'The token is saved, but the phone number id is missing. Copy it from Meta app → WhatsApp → API setup, then save.',
            ),
        await this.appWebhookCheck('whatsapp', hotel),
        await this.securityCheck('whatsapp', hotel),
      );
      return result('whatsapp', checks, account);
    }

    try {
      const phone = await this.graph.request<PhoneInfo>(
        'GET',
        `${this.waBase}/${phoneNumberId}`,
        { fields: 'display_phone_number,verified_name,quality_rating' },
        credentials.token,
      );
      account = {
        id: phoneNumberId,
        name: phone.verified_name ?? null,
        detail: phone.display_phone_number ?? null,
      };
      const quality = phone.quality_rating ? ` · quality ${phone.quality_rating}` : '';
      checks.push(
        ok(
          'token',
          'Token and number',
          `${phone.display_phone_number ?? phoneNumberId} · ${phone.verified_name ?? '?'}${quality}`,
        ),
      );
    } catch (error) {
      checks.push(fail('token', 'Token and number', `Meta rejected them: ${message(error)}`));
      return result('whatsapp', checks, account);
    }

    if (!credentials.businessAccountId) {
      checks.push(
        warn(
          'waba',
          'Business account',
          'No WhatsApp business account id: the app subscription cannot be checked.',
        ),
      );
    } else {
      try {
        const apps = await this.graph.request<SubscribedApps>(
          'GET',
          `${this.waBase}/${credentials.businessAccountId}/subscribed_apps`,
          {},
          credentials.token,
        );
        const appId = await this.app.appId(hotel.id);
        const list = apps.data ?? [];
        const ours = appId
          ? list.some((app) => app.whatsapp_business_api_data?.id === appId || app.id === appId)
          : list.length > 0;
        checks.push(
          ours
            ? ok('waba', 'Business account', 'Subscribed to the app: messages are delivered.')
            : fail(
                'waba',
                'Business account',
                'Not subscribed to this app. Connect again to subscribe it.',
              ),
        );
      } catch (error) {
        checks.push(fail('waba', 'Business account', message(error)));
      }
    }

    checks.push(await this.appWebhookCheck('whatsapp', hotel));
    checks.push(await this.securityCheck('whatsapp', hotel));
    if (!hotel.channel.whatsappEnabled) {
      checks.push(warn('enabled', 'Channel', 'WhatsApp is switched off for this hotel.'));
    }
    return result('whatsapp', checks, account);
  }

  // ── Instagram ────────────────────────────────────────────────────────

  async connectInstagram(
    hotel: Hotel,
    input: { token?: string | null; accountId?: string | null },
  ): Promise<ChannelConnection> {
    const stored = await this.secrets.instagram(hotel.id);
    const token = input.token?.trim() || stored?.token;
    if (!token) throw new BadRequestException('Paste the Instagram access token.');

    const info = await this.inspectToken(hotel, token);
    if (!info.valid)
      throw new BadRequestException(
        `Meta says the token is not valid: ${info.error ?? 'unknown reason'}`,
      );

    let accounts: Array<{ id: string; username?: string }>;
    try {
      accounts =
        (
          await this.graph.request<{ data?: Array<{ id: string; username?: string }> }>(
            'GET',
            `${this.igBase}/me/assigned_instagram_accounts`,
            { fields: 'id,username' },
            token,
          )
        ).data ?? [];
    } catch (error) {
      throw new BadRequestException(
        `Could not list the token's Instagram accounts: ${message(error)}`,
      );
    }
    if (!accounts.length) {
      throw new BadRequestException(
        'The token covers no Instagram account. Share one when generating the token.',
      );
    }

    const wanted = input.accountId?.trim() || null;
    const account = wanted
      ? accounts.find((candidate) => candidate.id === wanted)
      : (accounts.find((candidate) => candidate.id === hotel.channel.instagramAccountId) ??
        (accounts.length === 1 ? accounts[0] : undefined));
    if (wanted && !account)
      throw new BadRequestException('That account is not covered by this token.');
    if (!account) {
      // Nothing is stored until the admin picks one.
      return {
        channel: 'instagram',
        ok: false,
        checks: [
          warn(
            'account',
            'Account',
            'The token covers several accounts. Pick the hotel’s account.',
          ),
        ],
        account: null,
        choices: accounts.map((candidate) => ({
          id: candidate.id,
          username: candidate.username ?? null,
        })),
      };
    }

    const owner = await this.hotels.findIdByChannelField('channel.instagramAccountId', account.id);
    if (owner && owner !== hotel.id) {
      throw new ConflictException('This Instagram account is already connected to another hotel.');
    }

    const subscribe = (fields: string[]) =>
      this.graph.request(
        'POST',
        `${this.igBase}/${account.id}/subscribed_apps`,
        // Postbacks carry card button taps (Explore / Book now).
        { subscribed_fields: fields.join(',') },
        token,
      );
    try {
      try {
        await subscribe(instagramFields(hotel));
      } catch (error) {
        // Without the comments permission a shop still gets its DMs; the
        // status shows what is missing.
        if (instagramFields(hotel) === INSTAGRAM_FIELDS) throw error;
        this.logger.warn(`Instagram comments not subscribed for ${hotel.id}: ${message(error)}`);
        await subscribe(INSTAGRAM_FIELDS);
      }
    } catch (error) {
      throw new BadRequestException(
        `Could not subscribe the account to the app: ${message(error)}`,
      );
    }

    await this.secrets.setInstagram({
      hotelId: hotel.id,
      token,
      expiresAt: info.expiresAt,
      neverExpires: info.neverExpires,
    });
    const updated = await this.hotels.update(hotel.id, {
      channel: {
        ...hotel.channel,
        instagramEnabled: true,
        instagramAccountId: account.id,
        instagramUsername: account.username ?? hotel.channel.instagramUsername ?? null,
      },
    });
    return this.instagramStatus(updated);
  }

  async instagramStatus(hotel: Hotel): Promise<ChannelConnection> {
    const checks: ConnectionCheck[] = [];
    const credentials = await this.secrets.instagram(hotel.id);
    const accountId = hotel.channel.instagramAccountId;
    const account: ChannelConnection['account'] = accountId
      ? {
          id: accountId,
          name: hotel.channel.instagramUsername ? `@${hotel.channel.instagramUsername}` : null,
          detail: null,
        }
      : null;

    if (!credentials || !accountId) {
      checks.push(
        !credentials
          ? fail('token', 'Token', 'No access token is saved. Paste one, then save.')
          : fail(
              'account',
              'Account',
              'The token is saved, but no account is connected. Press Verify & save: the account id is found from the token.',
            ),
        await this.appWebhookCheck('instagram', hotel),
        await this.securityCheck('instagram', hotel),
      );
      return result('instagram', checks, account);
    }

    let info: TokenInfo;
    try {
      info = await this.inspectToken(hotel, credentials.token);
    } catch (error) {
      checks.push(fail('token', 'Token', message(error)));
      return result('instagram', checks, account);
    }
    if (!info.valid) {
      checks.push(
        fail('token', 'Token', `Not valid: ${info.error ?? 'unknown reason'}. Paste a new token.`),
      );
      return result('instagram', checks, account);
    }
    const scopes =
      industryOf(hotel) === 'retail'
        ? [...IG_SCOPES, IG_COMMENT_SCOPE, IG_PUBLISH_SCOPE]
        : IG_SCOPES;
    const missing = scopes.filter((scope) => !info.scopes.includes(scope));
    const expiry = info.neverExpires
      ? 'never expires'
      : `expires ${info.expiresAt?.toISOString().slice(0, 10)}`;
    checks.push(
      missing.length
        ? warn(
            'token',
            'Token',
            `Valid, ${expiry}, but missing permission: ${missing.join(', ')}.${
              missing.includes(IG_PUBLISH_SCOPE)
                ? ' Without instagram_content_publish the Posts page cannot post.'
                : ''
            }`,
          )
        : ok('token', 'Token', `Valid, ${expiry}.`),
    );

    try {
      const apps = await this.graph.request<SubscribedApps>(
        'GET',
        `${this.igBase}/${accountId}/subscribed_apps`,
        {},
        credentials.token,
      );
      const fields = (apps.data ?? []).flatMap((app) => app.subscribed_fields ?? []);
      const missing = instagramFields(hotel).filter((field) => !fields.includes(field));
      checks.push(
        !fields.includes('messages')
          ? fail('account', 'Account', 'Not subscribed to messages. Connect again to subscribe it.')
          : missing.length
            ? warn(
                'account',
                'Account',
                missing.includes('messaging_postbacks')
                  ? `DMs are delivered, but card button taps are not (missing ${missing.join(', ')}). Connect again to fix it.`
                  : 'DMs are delivered, but comments under your posts are not. Allow instagram_manage_comments for the token, then connect again.',
              )
            : ok(
                'account',
                'Account',
                industryOf(hotel) === 'retail'
                  ? 'Subscribed to the app: DMs, card taps and comments are delivered.'
                  : 'Subscribed to the app: DMs and card taps are delivered.',
              ),
      );
    } catch (error) {
      checks.push(fail('account', 'Account', message(error)));
    }

    checks.push(await this.appWebhookCheck('instagram', hotel));
    checks.push(await this.securityCheck('instagram', hotel));
    if (!hotel.channel.instagramEnabled) {
      checks.push(warn('enabled', 'Channel', 'Instagram is switched off for this hotel.'));
    }
    return result('instagram', checks, account);
  }

  // ── App webhook (shared by every hotel on the same app) ──────────────────────────────

  /** Points the Meta app's webhook for this channel at this server. */
  async registerWebhook(
    hotel: Hotel,
    channel: 'whatsapp' | 'instagram',
    rawUrl?: string | null,
    /** Events to subscribe; null for everything this business uses. */
    chosen?: readonly string[] | null,
  ): Promise<ConnectionCheck> {
    const app = await this.appCredentials(hotel);
    if (!app) throw new BadRequestException("Set this business's Meta app first.");
    const verifyToken =
      channel === 'whatsapp' ? this.config.whatsappVerifyToken : this.config.instagramVerifyToken;
    if (!verifyToken) {
      throw new BadRequestException(
        `Set ${channel === 'whatsapp' ? 'WHATSAPP_VERIFY_TOKEN' : 'INSTAGRAM_VERIFY_TOKEN'} on the server first.`,
      );
    }
    const callbackUrl = rawUrl?.trim()
      ? resolveCallbackUrl(rawUrl, WEBHOOK_PATHS[channel], hotel.slug)
      : this.callbackUrl(channel, hotel);
    if (!callbackUrl.startsWith('https://')) {
      throw new BadRequestException(
        `Meta needs an https URL, got ${callbackUrl}. Use the tunnel's https URL.`,
      );
    }
    const handshake = await this.graph.handshake(callbackUrl, verifyToken);
    if (!handshake.ok) throw new BadRequestException(handshake.detail);

    const register = (fields: string) =>
      this.graph.request('POST', `${this.base(channel)}/${app.id}/subscriptions`, {
        object: APP_OBJECT[channel],
        callback_url: callbackUrl,
        verify_token: verifyToken,
        fields,
        include_values: 'true',
        access_token: app.token,
      });
    // Saving only adds events at Meta; unticked ones are removed separately.
    const saved = await this.savedFields(channel, app);
    const fields = webhookFields(channel, hotel, chosen, saved);
    const essential = fields.filter((field) => ESSENTIAL_FIELDS[channel].includes(field));
    let refused = null as string | null;
    try {
      // An app missing a permission (comments, insights…) still gets DMs and taps.
      await register(fields.join(',')).catch((error: unknown) => {
        if (essential.length === fields.length) throw error;
        refused = `${fields.filter((field) => !essential.includes(field)).join(', ')} (${message(error)})`;
        this.logger.warn(`Webhook with essentials only for ${hotel.id}: ${refused}`);
        return register(essential.join(','));
      });
    } catch (error) {
      throw new BadRequestException(`Meta did not accept the webhook: ${message(error)}`);
    }
    this.logger.log(`Registered the ${channel} webhook at ${callbackUrl}`);
    // Unticked events (never messages); only when the admin chose the list.
    const unticked = chosen
      ? saved.filter((field) => field !== 'messages' && !fields.includes(field))
      : [];
    if (unticked.length) {
      await this.graph
        .request('DELETE', `${this.base(channel)}/${app.id}/subscriptions`, {
          object: APP_OBJECT[channel],
          fields: unticked.join(','),
          access_token: app.token,
        })
        .catch((error: unknown) => {
          refused ??= `could not remove ${unticked.join(', ')}: ${message(error)}`;
        });
    }
    const check = await this.appWebhookCheck(channel, hotel);
    if (!refused || check.status !== 'ok') return check;
    const kept = check.fields?.length ? check.fields : essential;
    return {
      ...check,
      status: 'warn',
      detail: `Meta refused: ${refused}. Saved ${kept.join(', ')}.`,
    };
  }

  /** The events Meta has saved for this app's webhook; none when unknown. */
  private async savedFields(
    channel: 'whatsapp' | 'instagram',
    app: { id: string; token: string },
  ): Promise<string[]> {
    try {
      const { data } = await this.graph.request<AppSubscriptions>(
        'GET',
        `${this.base(channel)}/${app.id}/subscriptions`,
        { access_token: app.token },
      );
      const subscription = (data ?? []).find((entry) => entry.object === APP_OBJECT[channel]);
      return (subscription?.fields ?? []).map((field) =>
        typeof field === 'string' ? field : field.name,
      );
    } catch {
      return [];
    }
  }

  private async appWebhookCheck(
    channel: 'whatsapp' | 'instagram',
    hotel: Hotel,
  ): Promise<ConnectionCheck> {
    const app = await this.appCredentials(hotel);
    if (!app) return skip('webhook', 'App webhook', 'No Meta app is set; cannot check.');
    try {
      const { data } = await this.graph.request<AppSubscriptions>(
        'GET',
        `${this.base(channel)}/${app.id}/subscriptions`,
        { access_token: app.token },
      );
      const subscription = (data ?? []).find((entry) => entry.object === APP_OBJECT[channel]);
      if (!subscription) return fail('webhook', 'App webhook', 'Not registered with Meta yet.');
      const value = subscription.callback_url ?? null;
      const fields = (subscription.fields ?? []).map((field) =>
        typeof field === 'string' ? field : field.name,
      );
      if (!fields.includes('messages')) {
        return {
          ...fail('webhook', 'App webhook', 'Registered, but not subscribed to messages.'),
          value,
          fields,
        };
      }
      if (channel === 'instagram' && !fields.includes('messaging_postbacks')) {
        return {
          ...warn(
            'webhook',
            'App webhook',
            'DMs are delivered, but taps on card buttons are not. Tick "Button taps" below and save.',
          ),
          value,
          fields,
        };
      }
      if (
        channel === 'instagram' &&
        industryOf(hotel) === 'retail' &&
        !fields.includes('comments')
      ) {
        return {
          ...warn(
            'webhook',
            'App webhook',
            'DMs are delivered, but comments are not. Tick "Comments" below and save.',
          ),
          value,
          fields,
        };
      }
      if (subscription.active === false) {
        return { ...warn('webhook', 'App webhook', 'Registered but inactive.'), value, fields };
      }
      // Media links (photos, PDFs) use APP_BASE_URL, so Meta must reach that host too.
      const expected = this.callbackUrl(channel, hotel);
      if (value && new URL(value).origin !== new URL(expected).origin) {
        return {
          ...warn(
            'webhook',
            'App webhook',
            `Delivers to ${value}, but the server's APP_BASE_URL is ${new URL(expected).origin}: photo and PDF links use that address.`,
          ),
          value,
          fields,
        };
      }
      return {
        ...ok('webhook', 'App webhook', `Delivers to ${value ?? expected}.`),
        value,
        fields,
      };
    } catch (error) {
      return fail('webhook', 'App webhook', message(error));
    }
  }

  private async securityCheck(
    channel: 'whatsapp' | 'instagram',
    hotel: Hotel,
  ): Promise<ConnectionCheck> {
    const verifyToken =
      channel === 'whatsapp' ? this.config.whatsappVerifyToken : this.config.instagramVerifyToken;
    return (await this.app.webhookSecret(channel, hotel.id)) && verifyToken
      ? ok('signature', 'Webhook security', 'App secret and verify token are set.')
      : fail(
          'signature',
          'Webhook security',
          `Set the Meta app above, and ${channel.toUpperCase()}_VERIFY_TOKEN on the server.`,
        );
  }

  // ── helpers ──────────────────────────────────────────────────────────

  private async inspectToken(hotel: Hotel, token: string): Promise<TokenInfo> {
    const app = await this.appCredentials(hotel);
    if (!app) throw new BadRequestException("Set this business's Meta app first.");
    const response = await this.graph.request<DebugToken>(
      'GET',
      `${this.igBase}/debug_token`,
      { input_token: token },
      app.token,
    );
    const data = response.data ?? {};
    const expiresAt = data.expires_at ?? 0;
    return {
      valid: data.is_valid === true,
      neverExpires: expiresAt === 0,
      expiresAt: expiresAt === 0 ? null : new Date(expiresAt * 1_000),
      scopes: data.scopes ?? [],
      error: data.error?.message ?? null,
    };
  }

  private async appCredentials(hotel: Hotel): Promise<{ id: string; token: string } | null> {
    const app = await this.app.credentials(hotel.id);
    return app ? { id: app.id, token: `${app.id}|${app.secret}` } : null;
  }

  callbackUrl(channel: 'whatsapp' | 'instagram', hotel: Pick<Hotel, 'slug'>): string {
    return webhookUrl(this.config.appBaseUrl, channel, hotel.slug);
  }

  private base(channel: 'whatsapp' | 'instagram'): string {
    return channel === 'whatsapp' ? this.waBase : this.igBase;
  }

  private get waBase(): string {
    return `${this.config.whatsappGraphBase}/${this.config.whatsappApiVersion}`;
  }

  private get igBase(): string {
    return `${this.config.instagramGraphBase}/${this.config.instagramApiVersion}`;
  }
}

interface TokenInfo {
  valid: boolean;
  neverExpires: boolean;
  expiresAt: Date | null;
  scopes: string[];
  error: string | null;
}

function result(
  channel: ChannelConnection['channel'],
  checks: ConnectionCheck[],
  account: ChannelConnection['account'],
): ChannelConnection {
  return { channel, ok: !checks.some((check) => check.status === 'fail'), checks, account };
}

const check =
  (status: CheckStatus) =>
  (key: string, label: string, detail: string): ConnectionCheck => ({ key, label, status, detail });
const ok = check('ok');
const warn = check('warn');
const fail = check('fail');
const skip = check('skip');

function message(error: unknown): string {
  return error instanceof MetaGraphError || error instanceof Error ? error.message : String(error);
}

/** Accepts a bare base/tunnel URL and appends the webhook path when missing. */
export function resolveCallbackUrl(raw: string, webhookPath: string, slug?: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new BadRequestException('Enter a full URL, like https://example.ngrok-free.app');
  }
  if (url.protocol !== 'https:')
    throw new BadRequestException('Meta requires an https webhook URL.');
  url.search = '';
  url.hash = '';
  // A pasted webhook address (with or without a slug) keeps only what comes before it.
  const path = url.pathname
    .replace(/\/+$/, '')
    .replace(/\/api\/webhooks\/(?:whatsapp|instagram)(?:\/[^/]*)?$/, '');
  url.pathname = path + webhookPath + (slug ? `/${encodeURIComponent(slug)}` : '');
  return url.toString().replace(/\/+$/, '');
}

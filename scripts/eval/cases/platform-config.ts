import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import {
  applyEnabledAgents,
  BudgetedRunner,
} from '../../../src/agent/orchestrator/orchestrator.service';
import { resolveAgentConfig } from '../../../src/agent/orchestrator/agent-config';
import { SPECIALISTS } from '../../../src/agent/orchestrator/specialists';
import { auth } from '../../../src/auth/auth';
import { REQUIRE_PERMISSION_KEY } from '../../../src/auth/decorators';
import { PermissionGuard } from '../../../src/auth/guards/permission.guard';
import { QuoteService } from '../../../src/booking/quote.service';
import { isEncrypted } from '../../../src/common/crypto.util';
import { ConfigService } from '../../../src/config/config.service';
import { HotelSecretService } from '../../../src/hotels/hotel-secret.service';
import { HOTEL_DEFAULTS } from '../../../src/hotels/hotel-defaults';
import { PlatformHotelsController } from '../../../src/hotels/platform-hotels.controller';
import { HotelRepository } from '../../../src/prisma/mongo/repositories/hotel.repository';
import { HotelSecretRepository } from '../../../src/prisma/mongo/repositories/hotel-secret.repository';
import { AuditLogRepository } from '../../../src/prisma/mongo/repositories/ops.repository';
import {
  MemberRepository,
  UserRepository,
} from '../../../src/prisma/mongo/repositories/organization.repository';
import { mongoClient } from '../../../src/prisma/mongo.client';
import { assert, assertEqual } from '../assert';

/**
 * The platform admin console API: agent, booking, channels, credentials
 * (set, status, reveal with password, rate limit), status and activity, plus
 * how the orchestrator applies the agent settings.
 */

async function rejects<T extends Error>(
  run: () => Promise<unknown>,
  type: new (...args: never[]) => T,
  label: string,
): Promise<T> {
  try {
    await run();
  } catch (error) {
    assert(error instanceof type, `${label}: expected ${type.name}, got ${String(error)}`);
    return error;
  }
  throw new Error(`${label}: expected ${type.name}, but it succeeded`);
}

const PASSWORD = 'correct-horse-battery-9';
const TOKEN = 'EAAWtesttoken-abcdef-1234';

export const platformConfigCase = {
  name: 'platform-config',
  async run(): Promise<void> {
    // ── Pure: agent settings resolve, clamp and route ───────────────────
    const defaults = resolveAgentConfig({ agent: null });
    assertEqual(defaults.orchestrator, false, 'off by default');
    assertEqual(defaults.maxModelCalls, 3, 'default budget');
    assertEqual(defaults.confidenceFloor, 0.5, 'default floor');
    assertEqual(defaults.verifyAnswers, true, 'verifier on by default');
    assertEqual(defaults.specialists.booking.maxTokens, 700, 'default tokens');

    const wild = resolveAgentConfig({
      agent: {
        orchestrator: true,
        verifyAnswers: false,
        maxModelCalls: 99,
        confidenceFloor: -1,
        specialists: {
          info: { enabled: false, instructions: null, maxTokens: 5 },
          booking: { enabled: false, instructions: `  ${'x'.repeat(2_000)}  `, maxTokens: null },
          escalation: { enabled: false, instructions: null, maxTokens: null },
          smalltalk: null,
        },
      },
    });
    assertEqual(wild.maxModelCalls, 4, 'budget clamped');
    assertEqual(wild.confidenceFloor, 0.1, 'floor clamped');
    assertEqual(wild.verifyAnswers, false, 'verifier can be switched off');
    assertEqual(wild.specialists.info.enabled, true, 'info cannot be disabled');
    assertEqual(wild.specialists.escalation.enabled, true, 'escalation cannot be disabled');
    assertEqual(wild.specialists.booking.enabled, false, 'booking can be disabled');
    assertEqual(wild.specialists.info.maxTokens, 100, 'tokens clamped');
    assertEqual(wild.specialists.booking.instructions?.length, 1_000, 'instructions capped');

    const remapped = applyEnabledAgents(
      { primary: 'booking', secondary: 'info', source: 'rules', reason: 'booking_signal' },
      wild,
    );
    assertEqual(remapped.primary, 'info', 'disabled booking routes to info');
    assertEqual(remapped.secondary, null, 'collapsed routes become one');

    const instructed = SPECIALISTS.info.build({
      hotel: {
        name: 'H',
        timezone: 'Asia/Kolkata',
        persona: {
          agentName: 'A',
          tone: 'warm',
          defaultLocale: 'en',
          locales: ['en'],
          useEmoji: false,
        },
        provider: { showPrices: false },
      },
      context: '',
      history: [],
      message: 'hi',
      now: new Date(),
      supportsInteractive: false,
      inquiry: null,
      quote: null,
      mode: 'primary',
      partner: null,
      instructions: 'Always mention the rooftop cafe.',
    }).system;
    assert(instructed.includes('HOTEL INSTRUCTIONS'), 'instructions section present');
    assert(instructed.includes('rooftop cafe'), 'instructions text present');
    assert(
      instructed.indexOf('RULES') < instructed.indexOf('HOTEL INSTRUCTIONS'),
      'rules come before hotel instructions',
    );

    let calls = 0;
    const two = new BudgetedRunner(
      {
        complete: () => {
          calls += 1;
          return Promise.resolve({
            text: '{}',
            provider: 'fake',
            model: 'f',
            latencyMs: 0,
            fallbacks: 0,
          });
        },
      },
      resolveAgentConfig({ agent: { orchestrator: true, maxModelCalls: 2 } as never })
        .maxModelCalls,
    );
    await two.complete({ system: '', messages: [] });
    await two.complete({ system: '', messages: [] });
    await rejects(() => two.complete({ system: '', messages: [] }), Error, 'budget follows config');
    assertEqual(calls, 2, 'configured budget enforced');

    // ── Controller is platform-only ─────────────────────────────────────
    assertEqual(
      new Reflector().get<string>(REQUIRE_PERMISSION_KEY, PlatformHotelsController),
      'platform:manage',
      'controller requires platform:manage',
    );

    // ── The guard resolves :slug for platform routes too ────────────────
    {
      const pilot = { id: 'h1', slug: 'pilot', organizationId: 'o1' };
      const guard = new PermissionGuard(
        new Reflector(),
        {
          findByOrganizationIds: () => Promise.resolve([]),
          findBySlug: (slug: string) => Promise.resolve(slug === 'pilot' ? pilot : null),
        } as unknown as HotelRepository,
        { findByUser: () => Promise.resolve([]) } as unknown as MemberRepository,
      );
      const contextFor = (role: string, slug: string) => {
        const request = { authUser: { id: 'u1', role }, params: { slug } } as unknown as Request;
        const context = {
          getHandler: () =>
            Object.getOwnPropertyDescriptor(PlatformHotelsController.prototype, 'getConfig')
              ?.value as unknown,
          getClass: () => PlatformHotelsController,
          switchToHttp: () => ({ getRequest: () => request }),
        } as unknown as ExecutionContext;
        return { request, context };
      };
      const admin = contextFor('admin', 'pilot');
      assert(await guard.canActivate(admin.context), 'platform admin passes the guard');
      assertEqual(
        admin.request.hotel?.id,
        'h1',
        'guard sets request.hotel on platform hotel routes',
      );
      await rejects(
        () => guard.canActivate(contextFor('admin', 'nope').context),
        NotFoundException,
        'unknown slug is 404',
      );
      await rejects(
        () => guard.canActivate(contextFor('user', 'pilot').context),
        ForbiddenException,
        'non-admin refused',
      );
    }

    if (!process.env.MONGODB_URL?.trim()) {
      console.log('  database part skipped: MONGODB_URL is not set');
      return;
    }

    const config = new ConfigService();
    const hotels = new HotelRepository();
    const audit = new AuditLogRepository();
    const secrets = new HotelSecretService(new HotelSecretRepository(), config);
    const controller = new PlatformHotelsController(
      hotels,
      secrets,
      new QuoteService(secrets),
      audit,
      new UserRepository(),
      config,
    );

    const stamp = Date.now();
    const email = `platform-eval-${stamp}@example.test`;
    const signUp = await auth.api.signUpEmail({
      body: { email, password: PASSWORD, name: 'Platform Eval' },
      asResponse: true,
    });
    const cookie = (signUp.headers.getSetCookie?.() ?? [signUp.headers.get('set-cookie') ?? ''])
      .map((value) => value.split(';')[0])
      .join('; ');
    assert(cookie, 'session cookie issued');
    const user = await mongoClient.user.findUnique({ where: { email } });
    assert(user, 'admin user created');
    const actor = { userId: user.id, platformAdmin: true, memberships: [] };
    const request = { headers: { cookie } } as unknown as Request;

    const hotelIds: string[] = [];
    const makeHotel = async (suffix: string) => {
      const created = await hotels.create({
        id: randomUUID().replace(/-/g, ''),
        organizationId: randomUUID().replace(/-/g, ''),
        slug: `platform-eval-${suffix}-${stamp}`,
        name: `Platform Eval ${suffix}`,
        timezone: 'Asia/Kolkata',
        ...HOTEL_DEFAULTS,
      });
      hotelIds.push(created.id);
      return created;
    };

    try {
      let hotel = await makeHotel('a');
      const other = await makeHotel('b');
      const fresh = async () => {
        const found = await hotels.findById(hotel.id);
        assert(found, 'hotel exists');
        hotel = found;
        return found;
      };

      // ── Config view ────────────────────────────────────────────────────
      const initial = await controller.getConfig(hotel);
      assertEqual(initial.agent.orchestrator, false, 'view: orchestrator off');
      assertEqual(initial.booking.djuboAvailable, false, 'view: no Djubo client yet');
      assert(
        initial.secrets.every((secret) => !secret.configured),
        'view: no credentials configured',
      );
      assert(initial.channels.webhooks.whatsapp.endsWith('/api/webhooks/whatsapp'), 'webhook url');

      // ── Agent ──────────────────────────────────────────────────────────
      const agent = await controller.updateAgent(hotel, actor, {
        orchestrator: true,
        maxModelCalls: 2,
        confidenceFloor: 0.35,
        specialists: {
          booking: { enabled: false, instructions: 'Mention the monsoon offer.' },
          info: { maxTokens: 450 },
        },
      });
      assertEqual(agent.agent.orchestrator, true, 'orchestrator on');
      assertEqual(agent.agent.maxModelCalls, 2, 'budget saved');
      assertEqual(agent.agent.confidenceFloor, 0.35, 'floor saved');
      assertEqual(agent.agent.specialists.booking.enabled, false, 'booking disabled');
      assertEqual(
        agent.agent.specialists.booking.instructions,
        'Mention the monsoon offer.',
        'instructions saved',
      );
      assertEqual(agent.agent.specialists.info.maxTokens, 450, 'tokens saved');

      await fresh();
      const partial = await controller.updateAgent(hotel, actor, {
        specialists: { booking: { enabled: true } },
      });
      assertEqual(partial.agent.specialists.booking.enabled, true, 'booking re-enabled');
      assertEqual(
        partial.agent.specialists.booking.instructions,
        'Mention the monsoon offer.',
        'untouched instructions kept',
      );
      assertEqual(partial.agent.maxModelCalls, 2, 'untouched budget kept');

      await rejects(
        () => controller.updateAgent(hotel, actor, { specialists: { info: { enabled: false } } }),
        BadRequestException,
        'info cannot be disabled',
      );
      await rejects(
        () => controller.updateAgent(hotel, actor, { maxModelCalls: 9 }),
        BadRequestException,
        'budget range enforced',
      );

      // ── Booking ────────────────────────────────────────────────────────
      await fresh();
      const booking = await controller.updateBooking(hotel, actor, {
        type: 'djubo',
        defaultRoomId: 'DLX',
        showPrices: true,
      });
      assertEqual(booking.booking.type, 'djubo', 'provider type saved');
      assertEqual(booking.booking.defaultRoomId, 'DLX', 'default room saved');
      assertEqual(booking.booking.showPrices, true, 'show prices saved');

      // ── Channels ───────────────────────────────────────────────────────
      await fresh();
      const phoneId = `eval-phone-${stamp}`;
      const channels = await controller.updateChannels(hotel, actor, {
        whatsappEnabled: true,
        whatsappPhoneNumberId: phoneId,
      });
      assertEqual(channels.channels.whatsappPhoneNumberId, phoneId, 'phone id saved');
      await rejects(
        () => controller.updateChannels(other, actor, { whatsappPhoneNumberId: phoneId }),
        ConflictException,
        'phone id unique across hotels',
      );

      // ── Credentials ────────────────────────────────────────────────────
      await fresh();
      const set = await controller.setSecret(hotel, actor, 'whatsapp.token', { value: TOKEN });
      const status = set.secrets.find((secret) => secret.key === 'whatsapp.token');
      assert(status?.configured, 'token configured');
      assertEqual(status?.preview, TOKEN.slice(-4), 'only the last four characters shown');
      assert(
        !JSON.stringify(set).includes(TOKEN.slice(0, 10)),
        'config view never contains the token',
      );
      const stored = await mongoClient.hotelSecret.findUnique({ where: { hotelId: hotel.id } });
      assert(stored?.whatsappToken && isEncrypted(stored.whatsappToken), 'stored encrypted');

      const plain = await controller.setSecret(hotel, actor, 'djubo.hotelId', { value: 'DJ-42' });
      assertEqual(
        plain.secrets.find((secret) => secret.key === 'djubo.hotelId')?.preview,
        'DJ-42',
        'non-sensitive id shown in full',
      );

      await rejects(
        () => controller.setSecret(hotel, actor, 'stripe.key', { value: 'x' }),
        NotFoundException,
        'unknown credential refused',
      );

      // ── Reveal ─────────────────────────────────────────────────────────
      await rejects(
        () =>
          controller.revealSecret(hotel, actor, 'whatsapp.token', { password: 'nope' }, request),
        ForbiddenException,
        'wrong password refused (403 so the web client does not sign out)',
      );
      const revealed = await controller.revealSecret(
        hotel,
        actor,
        'whatsapp.token',
        { password: PASSWORD },
        request,
      );
      assertEqual(revealed.value, TOKEN, 'right password reveals the value');

      const log = await audit.listForHotel(hotel.id, 50);
      assert(
        log.some((entry) => entry.action === 'secret.reveal'),
        'reveal audit-logged',
      );
      assert(
        log.some((entry) => entry.action === 'secret.reveal_denied'),
        'denial audit-logged',
      );
      assert(!JSON.stringify(log).includes(TOKEN), 'audit log never contains the credential');

      // 2 attempts used; 3 more allowed, the 6th is refused.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await controller
          .revealSecret(hotel, actor, 'whatsapp.token', { password: 'nope' }, request)
          .catch(() => undefined);
      }
      const limited = await rejects(
        () =>
          controller.revealSecret(hotel, actor, 'whatsapp.token', { password: PASSWORD }, request),
        HttpException,
        'reveal rate limited',
      );
      assertEqual(limited.getStatus(), 429, 'rate limit is 429');

      const cleared = await controller.clearSecret(hotel, actor, 'whatsapp.token');
      assertEqual(
        cleared.secrets.find((secret) => secret.key === 'whatsapp.token')?.configured,
        false,
        'credential cleared',
      );

      // ── Status and activity ────────────────────────────────────────────
      await fresh();
      const paused = await controller.updateStatus(hotel, actor, { status: 'paused' });
      assertEqual(paused.hotel.status, 'paused', 'hotel paused');
      const activity = await controller.activity(hotel);
      const actions = activity.entries.map((entry) => entry.action);
      for (const action of [
        'agent.update',
        'booking.update',
        'channels.update',
        'secret.set',
        'secret.clear',
        'hotel.status',
      ]) {
        assert(actions.includes(action), `activity has ${action}`);
      }
      assertEqual(activity.entries[0]?.actor, email, 'actor shown by email');
    } finally {
      for (const hotelId of hotelIds) {
        await mongoClient.auditLog.deleteMany({ where: { hotelId } });
        await mongoClient.hotelSecret.deleteMany({ where: { hotelId } });
        await mongoClient.hotel.delete({ where: { id: hotelId } }).catch(() => undefined);
      }
      await mongoClient.session.deleteMany({ where: { userId: user.id } });
      await mongoClient.account.deleteMany({ where: { userId: user.id } });
      await mongoClient.user.delete({ where: { id: user.id } }).catch(() => undefined);
    }
  },
};

import { BadRequestException, Body, Controller, Get, HttpException, HttpStatus, Inject, Post, UnauthorizedException } from '@nestjs/common';
import { CUSTOMER_TOOLS, LoginInput, PASSWORD, TOOL_METERS } from '@seedingsys/contracts';
import { audit, hashPassword, newSessionToken, SESSION_TTL_MS, sessionTokenHash, toolUsageSummary, tx, unknownUserHash, verifyPassword, type Db } from '@seedingsys/db';
import type { Clock } from '@seedingsys/domain';
import { z } from 'zod';
import { AllowCustomerTools, ownerScope, Public, type Principal } from './auth';
import { CLOCK, DB } from './tokens';
import { Actor, parse } from './util';

const MAX_FAILURES = 5;
const LOCK_MS = 10 * 60_000;

@Controller('auth')
export class AuthController {
  /** Failed sign-ins per username (in memory: enough to slow down guessing on a single API process). */
  private readonly failures = new Map<string, { count: number; until: number }>();

  constructor(@Inject(DB) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock) {}

  @Post('login')
  @Public()
  async login(@Body() body: unknown) {
    const { username, password } = parse(LoginInput, body);
    const now = this.clock.now();
    const failed = this.failures.get(username);
    if (failed && failed.count >= MAX_FAILURES && +now < failed.until) {
      throw new HttpException('Đăng nhập sai quá nhiều lần. Thử lại sau 10 phút.', HttpStatus.TOO_MANY_REQUESTS);
    }
    const user = await this.db.toolUser.findUnique({ where: { username } });
    const ok = await verifyPassword(password, user?.passwordHash ?? await unknownUserHash());
    if (!user || !ok) {
      const count = failed && +now < failed.until ? failed.count + 1 : 1;
      this.failures.set(username, { count, until: +now + LOCK_MS });
      throw new UnauthorizedException('Tên đăng nhập hoặc mật khẩu không đúng.');
    }
    if (user.disabled) throw new UnauthorizedException('Tài khoản đang bị khoá. Liên hệ quản trị viên.');
    this.failures.delete(username);
    const token = newSessionToken();
    const expiresAt = new Date(+now + SESSION_TTL_MS);
    await tx(this.db, async t => {
      await t.toolSession.deleteMany({ where: { userId: user.id, expiresAt: { lte: now } } });
      await t.toolSession.create({ data: { userId: user.id, tokenHash: sessionTokenHash(token), createdAt: now, expiresAt } });
      await t.toolUser.update({ where: { id: user.id }, data: { lastLoginAt: now } });
      await audit(t, { entityType: 'tool_user', entityId: user.id, action: 'login', actor: `user:${user.username}`, at: now });
    });
    return { token, expiresAt: expiresAt.toISOString() };
  }

  @Post('logout')
  @AllowCustomerTools(...CUSTOMER_TOOLS)
  async logout(@Actor() actor: Principal) {
    if (actor.sessionId) await this.db.toolSession.deleteMany({ where: { id: actor.sessionId } });
    return { ok: true };
  }

  @Post('password')
  @AllowCustomerTools(...CUSTOMER_TOOLS)
  async changePassword(@Body() body: unknown, @Actor() actor: Principal) {
    const input = parse(z.object({ current: z.string().min(1).max(200), next: PASSWORD }), body);
    if (!actor.userId) throw new BadRequestException('Mã truy cập không có mật khẩu để đổi.');
    const user = await this.db.toolUser.findUniqueOrThrow({ where: { id: actor.userId } });
    if (!await verifyPassword(input.current, user.passwordHash)) throw new BadRequestException('Mật khẩu hiện tại không đúng.');
    const now = this.clock.now();
    const passwordHash = await hashPassword(input.next);
    await tx(this.db, async t => {
      await t.toolUser.update({ where: { id: user.id }, data: { passwordHash } });
      // Sign out every other device.
      await t.toolSession.deleteMany({ where: { userId: user.id, id: { not: actor.sessionId } } });
      await audit(t, { entityType: 'tool_user', entityId: user.id, action: 'password_changed', actor: actor.actor, at: now });
    });
    return { ok: true };
  }

  /** The signed-in user's limits and what has been used. Empty for staff and access codes. */
  @Get('usage')
  @AllowCustomerTools(...CUSTOMER_TOOLS)
  async usage(@Actor() actor: Principal) {
    const userId = ownerScope(actor);
    if (!userId) return [];
    const usage = await toolUsageSummary(this.db, userId, this.clock.now());
    const tools = actor.tools ?? [];
    return usage.filter(row => tools.includes(TOOL_METERS[row.meter].tool));
  }
}

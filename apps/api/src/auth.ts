import { CanActivate, ExecutionContext, ForbiddenException, HttpException, HttpStatus, Inject, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { timingSafeEqual } from 'node:crypto';
import { ALL_CUSTOMER_TOOLS, CUSTOMER_TOOLS, customerTools, type CustomerTool, type ToolMeter } from '@seedingsys/contracts';
import type { AppConfig } from '@seedingsys/config';
import { consumeToolQuota, QuotaExceededError, SESSION_PREFIX, sessionTokenHash, type Db, type Tx } from '@seedingsys/db';
import { z } from 'zod';
import { CLOCK, CONFIG, DB, type Role } from './tokens';
import type { Clock } from '@seedingsys/domain';

export const ROLES_KEY = 'roles';
/** Roles allowed on a handler (admin is always allowed). No decorator = any authenticated role. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);
const CUSTOMER_TOOLS_KEY = Symbol('customer-tools');
export const AllowCustomerTools = (...tools: CustomerTool[]) => SetMetadata(CUSTOMER_TOOLS_KEY, tools);
const PUBLIC_KEY = Symbol('public');
/** No sign-in needed (the login endpoint itself). */
export const Public = () => SetMetadata(PUBLIC_KEY, true);

const accountType = z.enum(['admin', 'reviewer', 'operator', 'viewer', ...CUSTOMER_TOOLS, ALL_CUSTOMER_TOOLS]);
const tokenConfig = z.record(z.string().min(1), accountType);

export interface Principal {
  role: Role;
  actor: string;
  /** Set for customers: the only tools they may use. Absent = internal staff. */
  tools?: CustomerTool[];
  /** Set when signed in as a tool user (username + password). */
  userId?: string;
  username?: string;
  displayName?: string;
  sessionId?: string;
}

/** The tool user whose own B accounts and data a request is limited to; null = sees everything. */
export function ownerScope(actor?: Principal): string | null {
  return actor?.userId && actor.role !== 'admin' ? actor.userId : null;
}

/** Take quota for a signed-in user (admins and staff codes are not metered). Throws HTTP 429 in Vietnamese. */
export async function chargeQuota(t: Tx, actor: Principal | undefined, meter: ToolMeter, refs: (string | null)[], now: Date) {
  const userId = ownerScope(actor);
  if (!userId) return;
  try {
    await consumeToolQuota(t, userId, meter, refs, now);
  } catch (error) {
    if (error instanceof QuotaExceededError) throw new HttpException(error.message, HttpStatus.TOO_MANY_REQUESTS);
    throw error;
  }
}

/**
 * Two ways to sign in:
 *  - API_TOKENS maps each bearer token to an internal role or customer tool access (legacy access codes);
 *  - a session token from POST /auth/login (tool users with username + password).
 * Customers may use only endpoints explicitly marked for one of their tools.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  private readonly tokens: Array<{ token: Buffer; principal: Principal }>;

  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(CONFIG) cfg: AppConfig,
    @Inject(DB) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {
    const map = tokenConfig.safeParse(JSON.parse(cfg.API_TOKENS));
    if (!map.success) throw new Error('API_TOKENS must map access codes to supported roles or tools.');
    this.tokens = Object.entries(map.data).map(([token, account], index) => {
      const actor = `api:${account}#${index + 1}`;
      const principal: Principal = account === 'group-posts' || account === 'comment-scripts' || account === ALL_CUSTOMER_TOOLS
        ? { role: 'operator', actor, tools: customerTools(account) }
        : { role: account, actor };
      return { token: Buffer.from(token), principal };
    });
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    if (req.path === '/health') return true;
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets)) return true;
    const h = String(req.headers.authorization ?? '');
    const raw = h.startsWith('Bearer ') ? h.slice(7) : '';
    const principal = await this.resolve(raw);
    if (!principal) throw new UnauthorizedException();
    const tools = principal.tools;
    if (tools) {
      const allowed = this.reflector.getAllAndOverride<CustomerTool[]>(CUSTOMER_TOOLS_KEY, targets);
      if (!allowed?.some(tool => tools.includes(tool))) throw new ForbiddenException('Tài khoản của bạn chưa được cấp quyền dùng công cụ này.');
    }
    const roles = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, targets);
    if (roles && principal.role !== 'admin' && !roles.includes(principal.role)) throw new ForbiddenException();
    req.principal = { ...principal };
    return true;
  }

  private async resolve(raw: string): Promise<Principal | null> {
    if (!raw) return null;
    if (raw.startsWith(SESSION_PREFIX)) {
      const session = await this.db.toolSession.findUnique({ where: { tokenHash: sessionTokenHash(raw) }, include: { user: true } });
      if (!session || session.user.disabled || +session.expiresAt <= +this.clock.now()) return null;
      const { user } = session;
      const base = { actor: `user:${user.username}`, userId: user.id, username: user.username, displayName: user.displayName, sessionId: session.id };
      return user.role === 'ADMIN' ? { ...base, role: 'admin' } : { ...base, role: 'operator', tools: customerTools(user.tools as CustomerTool[]) };
    }
    const given = Buffer.from(raw);
    return this.tokens.find(t => t.token.length === given.length && timingSafeEqual(t.token, given))?.principal ?? null;
  }
}

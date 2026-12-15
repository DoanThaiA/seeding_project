import { CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable, SetMetadata, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { timingSafeEqual } from 'node:crypto';
import { ALL_CUSTOMER_TOOLS, CUSTOMER_TOOLS, customerCanUseTool, type CustomerTool, type CustomerToolAccess } from '@seedingsys/contracts';
import type { AppConfig } from '@seedingsys/config';
import { z } from 'zod';
import { CONFIG, type Role } from './tokens';

export const ROLES_KEY = 'roles';
/** Roles allowed on a handler (admin is always allowed). No decorator = any authenticated role. */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);
const CUSTOMER_TOOLS_KEY = Symbol('customer-tools');
export const AllowCustomerTools = (...tools: CustomerTool[]) => SetMetadata(CUSTOMER_TOOLS_KEY, tools);

const accountType = z.enum(['admin', 'reviewer', 'operator', 'viewer', ...CUSTOMER_TOOLS, ALL_CUSTOMER_TOOLS]);
const tokenConfig = z.record(z.string().min(1), accountType);

export interface Principal {
  role: Role;
  actor: string;
  tool?: CustomerToolAccess;
}

/**
 * API_TOKENS maps each bearer token to an internal role or access to one or both customer tools.
 * Customer tokens may use only endpoints explicitly marked for an allowed tool.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  private readonly tokens: Array<{ token: Buffer; principal: Principal }>;

  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(CONFIG) cfg: AppConfig,
  ) {
    const map = tokenConfig.safeParse(JSON.parse(cfg.API_TOKENS));
    if (!map.success) throw new Error('API_TOKENS must map access codes to supported roles or tools.');
    this.tokens = Object.entries(map.data).map(([token, account], index) => {
      const actor = `api:${account}#${index + 1}`;
      const principal: Principal = account === 'group-posts' || account === 'comment-scripts' || account === ALL_CUSTOMER_TOOLS
        ? { role: 'operator', actor, tool: account }
        : { role: account, actor };
      return { token: Buffer.from(token), principal };
    });
  }

  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    if (req.path === '/health') return true;
    const h = String(req.headers.authorization ?? '');
    const given = Buffer.from(h.startsWith('Bearer ') ? h.slice(7) : '');
    const hit = this.tokens.find((t) => t.token.length === given.length && timingSafeEqual(t.token, given));
    if (!hit) throw new UnauthorizedException();
    const targets = [ctx.getHandler(), ctx.getClass()];
    const { principal } = hit;
    const access = principal.tool;
    if (access) {
      const tools = this.reflector.getAllAndOverride<CustomerTool[]>(CUSTOMER_TOOLS_KEY, targets);
      if (!tools?.some(tool => customerCanUseTool(access, tool))) throw new ForbiddenException();
    }
    const allowed = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, targets);
    if (allowed && principal.role !== 'admin' && !allowed.includes(principal.role)) throw new ForbiddenException();
    req.principal = { ...principal };
    return true;
  }
}

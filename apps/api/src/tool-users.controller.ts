import { BadRequestException, Body, ConflictException, Controller, Delete, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Post, Put } from '@nestjs/common';
import { CUSTOMER_TOOLS, ToolUserCreate, ToolUserUpdate, type CustomerTool, type QuotaInput, type ToolUserView } from '@seedingsys/contracts';
import { audit, hashPassword, Prisma, toolUsageSummary, tx, type Db, type Tx } from '@seedingsys/db';
import type { Clock } from '@seedingsys/domain';
import { z } from 'zod';
import { Roles, type Principal } from './auth';
import { CLOCK, DB } from './tokens';
import { Actor, parse } from './util';

/** Admin: tool users, their tools and limits, and which B accounts each one owns. */
@Controller('tool-users')
@Roles('admin')
export class ToolUsersController {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock) {}

  @Get()
  async list(): Promise<{ users: ToolUserView[]; targets: Array<{ id: string; code: string; name: string; enabled: boolean; ownerId: string | null }> }> {
    const now = this.clock.now();
    const [users, targets] = await Promise.all([
      this.db.toolUser.findMany({ orderBy: [{ role: 'asc' }, { username: 'asc' }],
        include: { targets: { where: { archivedAt: null }, orderBy: { code: 'asc' }, select: { id: true, code: true, name: true } } } }),
      this.db.targetAccount.findMany({ where: { archivedAt: null }, orderBy: { code: 'asc' },
        select: { id: true, code: true, name: true, enabled: true, ownerId: true } }),
    ]);
    return { targets, users: await Promise.all(users.map(async user => ({
      id: user.id, username: user.username, displayName: user.displayName, role: user.role,
      tools: CUSTOMER_TOOLS.filter(tool => user.tools.includes(tool)), disabled: user.disabled,
      createdAt: user.createdAt.toISOString(), lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
      targets: user.targets, usage: await toolUsageSummary(this.db, user.id, now),
    }))) };
  }

  @Post()
  async create(@Body() body: unknown, @Actor() actor: Principal) {
    const input = parse(ToolUserCreate, body);
    const passwordHash = await hashPassword(input.password);
    const now = this.clock.now();
    try {
      return await tx(this.db, async t => {
        const user = await t.toolUser.create({ data: { username: input.username, displayName: input.displayName, passwordHash,
          role: input.role, tools: input.tools, disabled: input.disabled, createdAt: now } });
        await this.saveQuotas(t, user.id, input.quotas);
        await audit(t, { entityType: 'tool_user', entityId: user.id, action: 'created', actor: actor.actor, at: now,
          data: { username: user.username, role: user.role, tools: user.tools } });
        return { id: user.id };
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new ConflictException('Tên đăng nhập đã tồn tại.');
      throw error;
    }
  }

  @Put(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @Actor() actor: Principal) {
    const input = parse(ToolUserUpdate, body);
    const passwordHash = input.password ? await hashPassword(input.password) : undefined;
    const now = this.clock.now();
    return tx(this.db, async t => {
      const user = await t.toolUser.findUnique({ where: { id } });
      if (!user) throw new NotFoundException('Không tìm thấy người dùng.');
      if (id === actor.userId && (input.disabled || input.role === 'USER')) {
        throw new BadRequestException('Không thể tự khoá hoặc tự bỏ quyền quản trị của chính mình.');
      }
      await t.toolUser.update({ where: { id }, data: { displayName: input.displayName, role: input.role,
        tools: input.tools as CustomerTool[] | undefined, disabled: input.disabled, ...(passwordHash && { passwordHash }) } });
      if (input.quotas) await this.saveQuotas(t, id, input.quotas);
      // A new password, a lock or a role change signs the user out everywhere.
      if (passwordHash || input.disabled || (input.role && input.role !== user.role)) await t.toolSession.deleteMany({ where: { userId: id } });
      await audit(t, { entityType: 'tool_user', entityId: id, action: 'updated', actor: actor.actor, at: now,
        data: { ...input, password: input.password ? 'reset' : undefined } });
      return { id };
    });
  }

  @Delete(':id')
  async remove(@Param('id', ParseUUIDPipe) id: string, @Actor() actor: Principal) {
    if (id === actor.userId) throw new BadRequestException('Không thể tự xoá tài khoản đang đăng nhập.');
    const now = this.clock.now();
    return tx(this.db, async t => {
      const user = await t.toolUser.findUnique({ where: { id } });
      if (!user) throw new NotFoundException('Không tìm thấy người dùng.');
      // Their B accounts go back to the admin pool; past runs and scripts stay for the record.
      await t.toolUser.delete({ where: { id } });
      await audit(t, { entityType: 'tool_user', entityId: id, action: 'deleted', actor: actor.actor, at: now, data: { username: user.username } });
      return { deleted: true };
    });
  }

  /** Give a B account to a user (or take it back with userId = null). */
  @Put('targets/:targetId/owner')
  async setOwner(@Param('targetId', ParseUUIDPipe) targetId: string, @Body() body: unknown, @Actor() actor: Principal) {
    const { userId } = parse(z.object({ userId: z.string().uuid().nullable() }), body);
    const now = this.clock.now();
    return tx(this.db, async t => {
      const target = await t.targetAccount.findFirst({ where: { id: targetId, archivedAt: null } });
      if (!target) throw new NotFoundException('Không tìm thấy tài khoản B.');
      if (userId && !await t.toolUser.findUnique({ where: { id: userId } })) throw new NotFoundException('Không tìm thấy người dùng.');
      await t.targetAccount.update({ where: { id: targetId }, data: { ownerId: userId } });
      await audit(t, { entityType: 'target', entityId: targetId, action: 'owner_changed', actor: actor.actor, at: now,
        data: { from: target.ownerId, to: userId } });
      return { ownerId: userId };
    });
  }

  private async saveQuotas(t: Tx, userId: string, quotas: QuotaInput[]) {
    await t.toolQuota.deleteMany({ where: { userId } });
    const unique = [...new Map(quotas.map(q => [q.meter, q])).values()];
    if (unique.length) await t.toolQuota.createMany({ data: unique.map(q => ({ userId, ...q })) });
  }
}

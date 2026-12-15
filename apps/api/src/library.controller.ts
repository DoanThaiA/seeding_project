import { BadRequestException, Body, ConflictException, Controller, Get, Inject, NotFoundException, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ACTIVE, COMMENT_QUEUE_MS, COMMENT_READERS, COMMENT_SENDABLE_STATUSES, COMMENT_STALL_MS, Q, SUCCESS, UNRESOLVED, workflowFor, type PublishSnapshot } from '@seedingsys/contracts';
import { activeKillSwitch, activeReplayStatuses, advanceRoleCommentSchedule, audit, closeVariantReviewTasks, enqueue, freezeSnapshot, movePublication, moveSlot, openOperatorTask, prepareCommentDrafts, Prisma, rolePlanKey, roleTargetFilter, roleTimeUnavailable, SnapshotBlockedError, tx, type Db, type Tx } from '@seedingsys/db';
import { commentBody, commentReplayBody, facebookCommentId, facebookPostId as postId, facebookPostLink, facebookUrl, hashObject, removeAdvertisingLinks, type Clock } from '@seedingsys/domain';
import { Roles, type Principal } from './auth';
import { CLOCK, DB } from './tokens';
import { Actor, parse } from './util';

const SYNC_TIMEOUT_MS = 8 * 60_000;
const PAGE_SIZE = 25;
const syncPostChanged = Prisma.sql`(pv.revision_id<>sp.latest_revision_id
  OR (p.last_reason IS DISTINCT FROM 'operator_native_share' AND pv.caption IS DISTINCT FROM r.text))`;
const profileFields = { id: true, code: true, name: true, enabled: true } as const;
const assetFields = { id: true, kind: true, status: true, mime: true } as const;
const revisionFields = { id: true, text: true, albumTitle: true, incomplete: true, mediaStatus: true, raw: true,
  assets: { orderBy: { position: 'asc' as const }, select: { position: true, asset: { select: assetFields } } } } as const;
const variantFields = { id: true, targetId: true, caption: true, contentType: true, status: true, expiresAt: true, reviewReasons: true,
  snapshot: true, snapshotHash: true, revision: { select: revisionFields } } as const;
const publicationFields = { id: true, variantId: true, targetId: true, status: true, permalink: true, verifiedAt: true,
  lastReason: true, variant: { select: variantFields } } as const;

function revisionView(value: Prisma.SourcePostRevisionGetPayload<{ select: typeof revisionFields }>) {
  const { raw, ...revision } = value;
  const link = facebookUrl((raw as { sharedPermalink?: string } | null)?.sharedPermalink);
  return { ...revision, sharedPermalink: link?.href ?? null };
}

function variantView(value: Prisma.ContentVariantGetPayload<{ select: typeof variantFields }>, audience: string) {
  const { snapshot, revision, ...variant } = value;
  const frozen = snapshot as unknown as PublishSnapshot | null;
  const view = revisionView(revision);
  if (frozen?.publishAs || frozen?.mediaIncomplete) {
    const assets = new Map(view.assets.map(({ asset }) => [asset.id, asset]));
    view.assets = frozen.media.flatMap(({ assetId, position }) => {
      const asset = assets.get(assetId);
      return asset ? [{ asset, position }] : [];
    });
    if (frozen.publishAs) view.albumTitle = null;
  }
  return { ...variant, caption: frozen?.caption ?? variant.caption, audience: frozen?.audience ?? audience,
    mediaIncomplete: !!frozen?.mediaIncomplete, missingMedia: frozen?.missingMedia ?? 0, revision: view };
}

@Controller('library')
export class LibraryController {
  constructor(@Inject(DB) private readonly db: Db, @Inject(CLOCK) private readonly clock: Clock) {}

  @Get('profiles')
  async profiles() {
    const [sources, targets] = await Promise.all([
      this.db.source.findMany({ select: { ...profileFields, connector: true, lastSuccessAt: true, lastError: true, lastIncomplete: true,
        _count: { select: { posts: { where: { archivedAt: null } } } } } }),
      this.db.targetAccount.findMany({ where: { archivedAt: null },
        select: { ...profileFields, _count: { select: { publications: { where: { status: { in: [...SUCCESS] } } } } } } }),
    ]);
    const order = (a: { code: string }, b: { code: string }) => a.code.localeCompare(b.code, 'en', { numeric: true });
    return { sources: sources.sort(order).map(source => ({ ...source,
      lastIncomplete: Array.isArray(source.lastIncomplete) ? source.lastIncomplete.filter(flag => typeof flag === 'string') : [],
    })), targets: targets.sort(order) };
  }

  @Get('profiles/:code')
  async posts(@Param('code') rawCode: string, @Query('page') pageInput: unknown, @Query('q') queryInput: unknown, @Query('trash') trashInput?: unknown) {
    const code = parse(z.string().regex(/^[a-z0-9_-]{1,40}$/i), rawCode).toUpperCase();
    const page = parse(z.coerce.number().int().min(1).max(2000).default(1), pageInput);
    const query = parse(z.string().trim().max(120).default(''), queryInput);
    const trash = trashInput === '1';
    const [source, target] = await Promise.all([
      this.db.source.findUnique({ where: { code }, select: profileFields }),
      this.db.targetAccount.findUnique({ where: { code }, select: profileFields }),
    ]);
    if (!source && !target) throw new NotFoundException('Không tìm thấy profile.');
    const rows = await this.db.$queryRaw<Array<{ id: string; sourceCode: string; date: Date; snippet: string; contentType: string;
      mediaStatus: string; status: string; commentCount: number; scanStatus: string | null; archivedAt: Date | null }>>`
      SELECT p.id, s.code AS "sourceCode", coalesce(p.posted_at,p.first_seen_at) AS date,
        p.archived_at AS "archivedAt",
        left(coalesce(v.caption, r.text),240) AS snippet,
        coalesce(v.content_type,p.content_type)::text AS "contentType", r.media_status::text AS "mediaStatus",
        coalesce(CASE WHEN pub.status IN ('FAILED_CONFIRMED','CANCELLED') AND pub.variant_id<>v.id THEN NULL ELSE pub.status::text END,
          v.status::text,'COLLECTED') AS status, sc.status::text AS "scanStatus",
        (SELECT count(*)::int FROM source_comments c WHERE c.source_post_id=p.id) AS "commentCount"
      FROM source_posts p JOIN sources s ON s.id=p.source_id
      LEFT JOIN publications pub ON pub.source_post_id=p.id AND pub.target_id=${target?.id ?? null}::uuid
      LEFT JOIN LATERAL (
        SELECT x.* FROM content_variants x WHERE x.source_post_id=p.id AND x.target_id=${target?.id ?? null}::uuid
        AND (x.status!='SUPERSEDED' OR x.id=pub.variant_id)
        ORDER BY (x.id IS NOT DISTINCT FROM pub.variant_id AND coalesce(pub.status NOT IN ('FAILED_CONFIRMED','CANCELLED'), false)) DESC,
          x.created_at DESC, x.id DESC LIMIT 1
      ) v ON true
      JOIN source_post_revisions r ON r.id=coalesce(v.revision_id,p.latest_revision_id)
      LEFT JOIN LATERAL (SELECT status FROM comment_scans x WHERE x.source_post_id=p.id ORDER BY created_at DESC,id DESC LIMIT 1) sc ON true
      WHERE ${source?.id ? Prisma.sql`p.source_id=${source.id}::uuid` : Prisma.sql`v.id IS NOT NULL`}
        AND ${source ? (trash ? Prisma.sql`p.archived_at IS NOT NULL` : Prisma.sql`p.archived_at IS NULL`)
          : Prisma.sql`(p.archived_at IS NULL OR pub.status IN ('PUBLISHED_VERIFIED','OPERATOR_CONFIRMED'))`}
        AND (${query}='' OR strpos(lower(coalesce(v.caption,r.text)), lower(${query}))>0)
      ORDER BY ${target ? Prisma.sql`coalesce(pub.verified_at,v.created_at)` : Prisma.sql`coalesce(p.posted_at,p.first_seen_at)`} DESC, p.id DESC
      LIMIT ${PAGE_SIZE + 1} OFFSET ${(page - 1) * PAGE_SIZE}`;
    return { profile: source ?? target, kind: source ? 'source' : 'target', page, hasMore: rows.length > PAGE_SIZE, posts: rows.slice(0, PAGE_SIZE) };
  }

  @Get('posts/:id')
  async detail(@Param('id', ParseUUIDPipe) id: string) {
    const post = await this.db.sourcePost.findUnique({
      where: { id }, include: { source: { select: { ...profileFields, connector: true, resetGeneration: true, mappings: {
        where: { enabled: true }, select: { target: { select: { ...profileFields, audience: true } } }, orderBy: { target: { code: 'asc' } },
      } } } },
    });
    if (!post?.latestRevisionId) throw new NotFoundException('Không tìm thấy bài.');
    const [revision, variants, publications, scan, comments, authors, rolePlans] = await Promise.all([
      this.db.sourcePostRevision.findUniqueOrThrow({ where: { id: post.latestRevisionId }, select: revisionFields }),
      this.db.contentVariant.findMany({ where: { sourcePostId: id, status: { not: 'SUPERSEDED' } },
        orderBy: [{ targetId: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }], distinct: ['targetId'], select: variantFields }),
      this.db.publication.findMany({ where: { sourcePostId: id }, select: publicationFields }),
      this.db.commentScan.findFirst({ where: { sourcePostId: id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
      this.db.sourceComment.findMany({ where: { sourcePostId: id }, orderBy: [{ position: 'asc' }, { id: 'asc' }],
        select: { id: true, externalId: true, parentExternalId: true, authorName: true, text: true, permalink: true, postedAt: true,
          postedAtExact: true, isPostAuthor: true,
          replays: { select: { destinationId: true, authorTargetId: true, text: true, status: true, permalink: true, externalId: true, sendDetail: true, updatedAt: true,
            rolePlanId: true, scheduledAt: true,
            author: { select: { code: true } },
          } } } }),
      this.db.targetAccount.findMany({ where: { enabled: true, connector: { startsWith: 'fb-' } }, select: profileFields, orderBy: { code: 'asc' } }),
      this.db.commentRolePlan.findMany({ where: { sourcePostId: id }, select: { destinationId: true } }),
    ]);
    const ids = [...new Set([...post.source.mappings.map(m => m.target.id), ...variants.map(v => v.targetId), ...publications.map(p => p.targetId)])];
    const targets = await this.db.targetAccount.findMany({ where: { id: { in: ids } },
      select: { ...profileFields, audience: true, connector: true, profile: { select: { id: true } } }, orderBy: { code: 'asc' } });
    const { source, ...record } = post;
    const timedOut = scan?.status === 'RUNNING' && +this.clock.now() - +scan.updatedAt >= COMMENT_STALL_MS;
    return {
      post: { ...record, retiredByReset: record.resetGeneration < source.resetGeneration, permalink: facebookUrl(record.permalink)?.href ?? null },
      source: { id: source.id, code: source.code, name: source.name, enabled: source.enabled, connector: source.connector },
      revision: revisionView(revision),
      scan: timedOut ? { ...scan, status: 'FAILED', detail: 'Lượt quét đã hết thời gian. Có thể quét lại.' } : scan,
      canScan: !post.archivedAt && COMMENT_READERS.includes(source.connector) && (source.connector === 'fb-graph' || !!post.permalink),
      comments: comments.map(c => ({ ...c, text: commentBody(removeAdvertisingLinks(c.text)),
        ...(rolePlans.length > 0 && { originalText: c.text }),
        permalink: facebookUrl(c.permalink)?.href ?? null, replays: c.replays.map(r => {
        const stale = +this.clock.now() - +r.updatedAt >= (r.status === 'QUEUED' ? COMMENT_QUEUE_MS : COMMENT_STALL_MS);
        const text = !r.rolePlanId && ['DRAFT', 'APPROVED', 'QUEUED', 'FAILED'].includes(r.status) ? commentReplayBody(r.text, c.text) : r.text;
        if (stale && r.status === 'QUEUED') return { ...r, text, status: 'FAILED', sendDetail: 'Hết thời gian chờ worker. Có thể gửi lại.' };
        if (stale && r.status === 'SENDING') return { ...r, status: 'UNKNOWN', sendDetail: 'Chưa rõ kết quả. Đối chiếu trên Facebook.' };
        return { ...r, text };
      }) })),
      authors,
      rolePlans,
      destinations: targets.map(({ connector, profile, ...target }) => {
        const publication = publications.find(p => p.targetId === target.id);
        const permalink = facebookUrl(publication?.permalink);
        const variant = publication && !['CANCELLED', 'FAILED_CONFIRMED'].includes(publication.status)
          ? publication.variant : variants.find(v => v.targetId === target.id) ?? publication?.variant;
        return {
          target,
          commentRoleEligible: target.enabled && connector === 'fb-web' && !!profile,
          publication: publication ? { id: publication.id, status: publication.status, verifiedAt: publication.verifiedAt,
            permalink: permalink?.href ?? null, directLink: !!facebookPostLink(publication.permalink), lastReason: publication.lastReason } : null,
          variant: variant ? variantView(variant, target.audience) : null,
        };
      }),
    };
  }

  @Patch('posts/:id/archive')
  @Roles('reviewer')
  async archive(@Param('id', ParseUUIDPipe) id: string, @Body() body: unknown, @Actor() actor: Principal) {
    const { archived } = parse(z.object({ archived: z.boolean() }), body);
    const now = this.clock.now();
    return tx(this.db, async t => {
      const [post] = await t.$queryRaw<Array<{ archived_at: Date | null; retired: boolean }>>`
        SELECT p.archived_at, p.reset_generation < s.reset_generation AS retired
        FROM source_posts p JOIN sources s ON s.id=p.source_id WHERE p.id=${id}::uuid FOR UPDATE OF p`;
      if (!post) throw new NotFoundException('Không tìm thấy bài nguồn.');
      if (!archived && post.retired) throw new ConflictException('Bài thuộc kho trước lần làm lại. Hãy quét lại bài để đưa vào kho hiện tại.');
      if (!!post.archived_at === archived) return { ok: true };
      if (archived && await t.publication.findFirst({ where: { sourcePostId: id, status: { in: [...UNRESOLVED] } }, select: { id: true } })) {
        throw new ConflictException('Bài đang đăng hoặc chờ đối soát. Hoàn tất lượt đăng trước khi xóa khỏi kho.');
      }
      const comments = { source: { sourcePostId: id } } satisfies Prisma.PublicationCommentWhereInput;
      if (archived && await t.publicationComment.findFirst({ where: { ...comments, status: { in: ['SENDING', 'UNKNOWN'] } }, select: { id: true } })) {
        throw new ConflictException('Có bình luận đang gửi hoặc chờ đối chiếu. Hoàn tất lượt gửi trước khi xóa bài khỏi kho.');
      }
      await t.sourcePost.update({ where: { id }, data: { archivedAt: archived ? now : null, archivedBy: archived ? actor.actor : null } });
      if (archived) {
        const queued = await t.publication.findMany({ where: { sourcePostId: id, status: 'QUEUED' }, select: { id: true, slotId: true } });
        for (const p of queued) {
          if (await movePublication(t, { id: p.id, from: 'QUEUED', to: 'CANCELLED', actor: actor.actor, now, reason: 'SOURCE_POST_ARCHIVED' }) && p.slotId) {
            await moveSlot(t, { id: p.slotId, from: 'DISPATCHED', to: 'MISSED', actor: actor.actor, now, reason: 'SOURCE_POST_ARCHIVED' });
          }
        }
        await t.commentScan.updateMany({ where: { sourcePostId: id, status: { in: ['QUEUED', 'RUNNING'] } },
          data: { status: 'FAILED', detail: 'Bài nguồn đã chuyển vào thùng rác.', updatedAt: now } });
        await t.publicationComment.updateMany({ where: { ...comments, status: 'QUEUED' },
          data: { status: 'FAILED', sendDetail: 'Lượt gửi đã dừng vì bài nguồn được chuyển vào thùng rác.', updatedAt: now } });
      }
      const reviews = await t.contentVariant.findMany({ where: { sourcePostId: id, status: 'NEEDS_REVIEW',
        publications: { none: { status: { in: [...SUCCESS] } } } }, select: { id: true, targetId: true, reviewReasons: true } });
      for (const review of reviews) {
        if (archived) await closeVariantReviewTasks(t, review.id, actor.actor, now, 'source_post_archived');
        else await openOperatorTask(t, { variantId: review.id, targetId: review.targetId, kind: 'REVIEW_CONTENT', now,
          reason: (review.reviewReasons as string[])[0] ?? 'SOURCE_POST_RESTORED' });
      }
      await audit(t, { entityType: 'source_post', entityId: id, action: archived ? 'archived' : 'restored', actor: actor.actor, at: now });
      return { ok: true };
    });
  }

  @Get('profiles/:code/syncs')
  async profileSyncs(@Param('code') code: string) {
    const mappings = await this.db.sourceTargetMapping.findMany({
      where: { source: { code }, enabled: true },
      orderBy: { target: { code: 'asc' } },
      select: { target: { select: profileFields }, profileSyncs: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1,
        select: { id: true, phase: true, history: true, historyDone: true, publish: true, detail: true, createdAt: true, updatedAt: true },
      } },
    });
    const ids = mappings.flatMap(m => m.profileSyncs.map(s => s.id));
    const stats = ids.length ? await this.db.$queryRaw<Array<{
      id: string; posts: number; toReview: number; approved: number; posted: number; changed: number; missingMedia: number;
      waiting: number; working: number; needsCheck: number; duplicates: number; blocked: number;
      comments: number; commentsDrafted: number; commentsPosted: number; scansPending: number; scansPartial: number; scansComplete: number; scansUnrequested: number;
    }>>`
      SELECT i.sync_id AS id, count(*)::int AS posts,
        count(*) FILTER (WHERE v.status='NEEDS_REVIEW' AND coalesce(p.status::text,'') NOT IN ('PUBLISHED_VERIFIED','OPERATOR_CONFIRMED'))::int AS "toReview",
        count(*) FILTER (WHERE v.status='READY' AND coalesce(p.status::text,'') NOT IN ('PUBLISHED_VERIFIED','OPERATOR_CONFIRMED'))::int AS approved,
        count(*) FILTER (WHERE p.status IN ('PUBLISHED_VERIFIED','OPERATOR_CONFIRMED'))::int AS posted,
        count(*) FILTER (WHERE i.publish_status='PENDING')::int AS waiting,
        count(*) FILTER (WHERE p.status::text IN (${Prisma.join(['QUEUED', ...ACTIVE])}))::int AS working,
        count(*) FILTER (WHERE p.status IN ('UNKNOWN','RECONCILING','NEEDS_OPERATOR'))::int AS "needsCheck",
        count(*) FILTER (WHERE i.publish_status='DUPLICATE' AND coalesce(p.status::text,'') NOT IN ('PUBLISHED_VERIFIED','OPERATOR_CONFIRMED'))::int AS duplicates,
        count(*) FILTER (WHERE i.publish_status='BLOCKED' OR (i.publish_status='TRACKED' AND p.status IN ('FAILED_CONFIRMED','CANCELLED')))::int AS blocked,
        count(*) FILTER (WHERE p.status IN ('PUBLISHED_VERIFIED','OPERATOR_CONFIRMED') AND ${syncPostChanged})::int AS changed,
        count(*) FILTER (WHERE r.media_status IN ('PENDING','FAILED') OR r.incomplete ?| ARRAY['MEDIA_COUNT_UNKNOWN','MEDIA_UNAVAILABLE'])::int AS "missingMedia",
        coalesce(sum(c.stored),0)::int AS comments, coalesce(sum(c.prepared),0)::int AS "commentsDrafted", coalesce(sum(c.posted),0)::int AS "commentsPosted",
        count(*) FILTER (WHERE sc.status IN ('QUEUED','RUNNING'))::int AS "scansPending",
        count(*) FILTER (WHERE sc.status IN ('FAILED','PARTIAL'))::int AS "scansPartial",
        count(*) FILTER (WHERE sc.status='COMPLETE')::int AS "scansComplete",
        count(*) FILTER (WHERE sc.id IS NULL)::int AS "scansUnrequested"
      FROM profile_sync_items i JOIN profile_syncs ps ON ps.id=i.sync_id JOIN source_target_mappings m ON m.id=ps.mapping_id
      JOIN source_posts sp ON sp.id=i.source_post_id AND sp.archived_at IS NULL JOIN source_post_revisions r ON r.id=sp.latest_revision_id
      LEFT JOIN content_variants v ON v.revision_id=sp.latest_revision_id AND v.target_id=m.target_id
      LEFT JOIN publications p ON p.source_post_id=sp.id AND p.target_id=m.target_id
      LEFT JOIN content_variants pv ON pv.id=p.variant_id
      LEFT JOIN LATERAL (SELECT id,status FROM comment_scans WHERE source_post_id=sp.id ORDER BY created_at DESC,id DESC LIMIT 1) sc ON true
      LEFT JOIN LATERAL (
        SELECT count(*)::int AS stored, count(pc.id)::int AS prepared, count(*) FILTER (WHERE pc.status='POSTED')::int AS posted
        FROM source_comments c LEFT JOIN publication_comments pc ON pc.source_comment_id=c.id AND pc.destination_id=m.target_id
        WHERE c.source_post_id=sp.id
      ) c ON true
      WHERE i.sync_id IN (${Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`))}) GROUP BY i.sync_id` : [];
    const now = this.clock.now();
    return mappings.map(({ target, profileSyncs: [latest] }) => {
      const stale = latest && ['DISCOVERING','PREPARING'].includes(latest.phase) && +now - +latest.updatedAt >= SYNC_TIMEOUT_MS;
      return { target, latest: latest ? { ...latest, stats: stats.find(s => s.id === latest.id) ?? null,
        ...(stale && { phase: 'FAILED', detail: 'Lượt đồng bộ đã hết thời gian. Có thể chạy lại.' }),
      } : null };
    });
  }

  @Get('syncs/:id/items')
  async profileSyncItems(@Param('id', ParseUUIDPipe) id: string, @Query('filter') filterValue?: string, @Query('page') pageValue?: string) {
    const { filter, page } = parse(z.object({ filter: z.enum(['all', 'posted', 'missing', 'changed']).default('all'),
      page: z.coerce.number().int().min(1).max(10_000).default(1) }), { filter: filterValue, page: pageValue });
    const rows = await this.db.$queryRaw<Array<{ postId: string; caption: string; state: string; reason: string | null; permalink: string | null }>>`
      SELECT "postId", caption, state, reason, permalink FROM (
        SELECT sp.id AS "postId", left(r.text, 120) AS caption, p.permalink, coalesce(sp.posted_at, sp.first_seen_at) AS post_time,
          CASE WHEN p.status IN ('PUBLISHED_VERIFIED','OPERATOR_CONFIRMED') THEN CASE WHEN ${syncPostChanged} THEN 'CHANGED' ELSE 'POSTED' END
            WHEN p.status IN ('UNKNOWN','RECONCILING','NEEDS_OPERATOR') THEN 'CHECK'
            WHEN p.status::text IN (${Prisma.join(['QUEUED', ...ACTIVE])}) THEN 'WORKING'
            WHEN i.publish_status='DUPLICATE' THEN 'DUPLICATE'
            WHEN i.publish_status='BLOCKED' OR (i.publish_status='TRACKED' AND p.status IN ('FAILED_CONFIRMED','CANCELLED')) THEN 'BLOCKED'
            ELSE 'WAITING' END AS state,
          coalesce(CASE WHEN p.status IN ('UNKNOWN','RECONCILING','NEEDS_OPERATOR') THEN 'UNRESOLVED_PUBLICATION' END,
            i.publish_detail, CASE WHEN p.status IN ('FAILED_CONFIRMED','CANCELLED') THEN coalesce(p.last_reason, p.status::text) END) AS reason
        FROM profile_sync_items i JOIN profile_syncs ps ON ps.id=i.sync_id AND ps.publish
        JOIN source_target_mappings m ON m.id=ps.mapping_id
        JOIN source_posts sp ON sp.id=i.source_post_id AND sp.archived_at IS NULL
        JOIN source_post_revisions r ON r.id=sp.latest_revision_id
        LEFT JOIN publications p ON p.source_post_id=sp.id AND p.target_id=m.target_id
        LEFT JOIN content_variants pv ON pv.id=p.variant_id
        WHERE i.sync_id=${id}::uuid
      ) items
      WHERE ${filter === 'posted' ? Prisma.sql`state IN ('POSTED','CHANGED')` : filter === 'missing'
        ? Prisma.sql`state NOT IN ('POSTED','CHANGED','DUPLICATE')` : filter === 'changed' ? Prisma.sql`state='CHANGED'` : Prisma.sql`true`}
      ORDER BY post_time, "postId" LIMIT ${PAGE_SIZE + 1} OFFSET ${(page - 1) * PAGE_SIZE}`;
    return { items: rows.slice(0, PAGE_SIZE).map(row => ({ ...row, permalink: facebookPostLink(row.permalink)?.url.href ?? null })),
      more: rows.length > PAGE_SIZE };
  }

  @Post('profiles/:code/syncs')
  @Roles('operator')
  async queueProfileSync(@Param('code') code: string, @Body() body: unknown, @Actor() actor: Principal) {
    const { targetId, history, publish } = parse(z.object({ targetId: z.string().uuid(), history: z.boolean(), publish: z.boolean().default(false) }), body);
    const now = this.clock.now();
    return tx(this.db, async t => {
      const [row] = await t.$queryRaw<Array<{ id: string }>>`SELECT m.id FROM source_target_mappings m JOIN sources s ON s.id=m.source_id
        WHERE s.code=${code} AND m.target_id=${targetId}::uuid AND m.enabled FOR UPDATE OF m`;
      if (!row) throw new NotFoundException('Profile đích chưa có luồng từ nguồn này.');
      const mapping = await t.sourceTargetMapping.findUniqueOrThrow({ where: { id: row.id }, include: { source: true, target: true } });
      const active = await t.profileSync.findFirst({ where: { mappingId: row.id, phase: { in: ['DISCOVERING','PREPARING'] } } });
      if (active && +now - +active.updatedAt < SYNC_TIMEOUT_MS) return { syncId: active.id, queued: false };
      if (active) await t.profileSync.update({ where: { id: active.id }, data: { phase: 'FAILED', detail: 'Lượt trước đã hết thời gian.' } });
      const publishing = await t.profileSync.findFirst({ where: { mappingId: row.id, publish: true, phase: 'PREPARED',
        items: { some: { publishStatus: 'PENDING' } } } });
      if (publishing) return { syncId: publishing.id, queued: false };
      if (publish && !mapping.target.enabled) throw new ConflictException('Cần bật tài khoản đích trước khi đồng bộ và đăng.');
      if (history && (!mapping.source.enabled || (mapping.source.connector === 'fb-session' && !mapping.target.enabled))) {
        throw new ConflictException('Cần bật nguồn và phiên Facebook dùng để đọc. Bạn có thể chọn dữ liệu đã lưu ngay bây giờ.');
      }
      if (history && !['fb-public','fb-session','fb-graph'].includes(mapping.source.connector)) {
        throw new ConflictException('Kết nối nguồn này hỗ trợ đồng bộ từ dữ liệu đã lưu.');
      }
      const run = await t.profileSync.create({ data: { mappingId: row.id, phase: history ? 'DISCOVERING' : 'PREPARING',
        history, publish, capturedUntil: now, requestedBy: actor.actor } });
      await enqueue(t, Q.ProfileSync, { syncId: run.id, step: 0 });
      await audit(t, { entityType: 'profile_sync', entityId: run.id, action: 'requested', actor: actor.actor, at: now, data: { mappingId: row.id, history, publish } });
      return { syncId: run.id, queued: true };
    });
  }

  @Post('syncs/:id/approve')
  @Roles('reviewer')
  async approveProfileSync(@Param('id', ParseUUIDPipe) id: string, @Actor() actor: Principal) {
    const run = await this.db.profileSync.findUnique({ where: { id }, select: { phase: true, publish: true, mapping: { select: { enabled: true } } } });
    if (!run || run.publish || !run.mapping.enabled || run.phase !== 'PREPARED') throw new ConflictException('Lượt này không dùng thao tác duyệt hàng loạt.');
    const now = this.clock.now();
    const eligible = (variantId?: string) => Prisma.sql`
      SELECT v.id, r.text AS caption FROM profile_sync_items i
      JOIN profile_syncs ps ON ps.id=i.sync_id AND ps.phase='PREPARED'
      JOIN source_target_mappings m ON m.id=ps.mapping_id AND m.enabled
      JOIN source_posts sp ON sp.id=i.source_post_id AND sp.archived_at IS NULL
      JOIN content_variants v ON v.id=i.prepared_variant_id AND v.revision_id=sp.latest_revision_id
      JOIN source_post_revisions r ON r.id=v.revision_id
      WHERE i.sync_id=${id}::uuid AND v.status='NEEDS_REVIEW' AND v.target_id=m.target_id AND (v.expires_at IS NULL OR v.expires_at>${now})
        AND v.content_type NOT IN ('UNSUPPORTED','NAMED_ALBUM') AND coalesce(v.caption,r.text)=r.text AND (length(trim(r.text))>0 OR v.content_type='REEL')
        AND r.media_status IN ('READY','NOT_REQUIRED') AND r.incomplete='[]'::jsonb AND r.raw->>'sharedPermalink' IS NULL
        AND NOT EXISTS (SELECT 1 FROM publications p WHERE p.source_post_id=sp.id AND p.target_id=v.target_id AND p.status NOT IN ('CANCELLED','FAILED_CONFIRMED'))
      ${variantId ? Prisma.sql`AND v.id=${variantId}::uuid FOR SHARE OF sp,m FOR NO KEY UPDATE OF v`
        : Prisma.sql`ORDER BY sp.posted_at NULLS LAST, v.id LIMIT 50`}`;
    const items = await this.db.$queryRaw<Array<{ id: string }>>(eligible());
    let approved = 0;
    for (const { id: variantId } of items) {
      try {
        const ok = await tx(this.db, async t => {
          const [v] = await t.$queryRaw<Array<{ caption: string }>>(eligible(variantId));
          if (!v) return false;
          const frozen = await freezeSnapshot(t, { variantId, now, from: 'NEEDS_REVIEW', actor: actor.actor, reviewedBy: actor.actor, caption: v.caption });
          if (frozen) await closeVariantReviewTasks(t, variantId, actor.actor, now, 'profile_sync_approved');
          return frozen;
        });
        if (ok) approved++;
      } catch (error) {
        if (!(error instanceof SnapshotBlockedError)) throw error;
      }
    }
    return { approved };
  }

  @Post('posts/:id/comments/scan')
  @Roles('operator', 'reviewer')
  async queueComments(@Param('id', ParseUUIDPipe) id: string, @Actor() actor: Principal, @Body() body?: unknown) {
    const { archiveOnly, roleTargetId } = parse(z.object({ archiveOnly: z.boolean().optional(), roleTargetId: z.string().uuid().optional() }), body ?? {});
    const now = this.clock.now();
    return tx(this.db, async t => {
      await t.$queryRaw`SELECT id FROM source_posts WHERE id=${id}::uuid FOR UPDATE`;
      const record = await t.sourcePost.findUnique({ where: { id }, include: { source: true } });
      if (!record || record.archivedAt) throw new NotFoundException('Không tìm thấy bài hoặc bài đã chuyển vào thùng rác.');
      if (!COMMENT_READERS.includes(record.source.connector) || (record.source.connector !== 'fb-graph' && !record.permalink)) {
        throw new ConflictException('Kết nối hiện tại chưa đọc được bình luận cho bài này.');
      }
      if (await activeKillSwitch(t, { sourceId: record.sourceId, connector: record.source.connector })) {
        throw new ConflictException('Nguồn đang bị tạm dừng bằng công tắc dừng.');
      }
      if (roleTargetId) {
        const target = await t.targetAccount.findFirst({ where: { id: roleTargetId, ...roleTargetFilter, OR: [
          { publications: { some: { sourcePostId: id } } },
          { mappings: { some: { sourceId: record.sourceId, enabled: true } } },
        ] }, select: { id: true } });
        if (!target) throw new ConflictException('Hồ sơ B chưa sẵn sàng cho bước phân vai.');
        const previous = await t.commentRolePlan.findUnique({ where: rolePlanKey(id, roleTargetId), select: { id: true } });
        if (!previous) {
          if (await t.publicationComment.findFirst({ where: { destinationId: roleTargetId, source: { sourcePostId: id },
            status: { in: [...activeReplayStatuses] } }, select: { id: true } })) {
            throw new ConflictException('Cần hoàn tất lượt gửi cũ trước khi chuyển sang luồng phân vai.');
          }
          await t.commentRolePlan.create({ data: { sourcePostId: id, destinationId: roleTargetId, status: 'PENDING', createdAt: now, updatedAt: now } });
        }
      }
      const active = await t.commentScan.findFirst({ where: { sourcePostId: id, OR: [
        { status: 'QUEUED' }, { status: 'RUNNING', updatedAt: { gt: new Date(+now - COMMENT_STALL_MS) } },
      ] } });
      if (active) return { scanId: active.id, queued: false };
      await t.commentScan.updateMany({ where: { sourcePostId: id, status: 'RUNNING', updatedAt: { lte: new Date(+now - COMMENT_STALL_MS) } },
        data: { status: 'FAILED', detail: 'Lượt quét trước đã hết thời gian.', updatedAt: now } });
      const scan = await t.commentScan.create({ data: { sourcePostId: id, requestedBy: actor.actor, updatedAt: now } });
      await enqueue(t, Q.CommentScan, { scanId: scan.id, manual: true, archiveOnly: roleTargetId ? true : archiveOnly });
      await audit(t, { entityType: 'source_post', entityId: id, action: 'comments_scan_requested', actor: actor.actor, at: now,
        data: { scanId: scan.id, ...(archiveOnly && { archiveOnly }) } });
      return { scanId: scan.id, queued: true };
    });
  }

  @Patch('posts/:id/destinations/:targetId/comments/:commentId')
  @Roles('reviewer', 'operator')
  async updateComment(@Param('id', ParseUUIDPipe) id: string, @Param('targetId', ParseUUIDPipe) targetId: string,
    @Param('commentId', ParseUUIDPipe) commentId: string,
    @Body() body: unknown, @Actor() actor: Principal) {
    const input = parse(z.discriminatedUnion('action', [
      z.object({ action: z.literal('draft'), text: z.string().trim().min(1).max(4000), authorTargetId: z.string().uuid() }),
      z.object({ action: z.literal('approve'), text: z.string().trim().min(1).max(4000), authorTargetId: z.string().uuid() }),
      z.object({ action: z.literal('omit') }),
      z.object({ action: z.literal('send') }),
      z.object({ action: z.literal('posted'), permalink: z.string().max(2000).url() }),
      z.object({ action: z.literal('confirmed_absent') }),
    ]), body);
    const operation = input.action === 'send' || input.action === 'confirmed_absent';
    if (actor.role === 'operator' && !operation && input.action !== 'posted') throw new ConflictException('Cần quyền chỉnh sửa bình luận.');
    if (actor.role === 'reviewer' && operation) throw new ConflictException('Cần quyền vận hành để gửi hoặc đối chiếu lượt gửi bình luận.');
    return tx(this.db, async t => {
      await t.$queryRaw`SELECT id FROM source_posts WHERE id=${id}::uuid FOR UPDATE`;
      const post = await t.sourcePost.findUnique({ where: { id }, select: { sourceId: true, archivedAt: true } });
      if (!post || post.archivedAt) throw new NotFoundException('Không tìm thấy bài hoặc bài đã chuyển vào thùng rác.');
      const pub = await t.publication.findUnique({ where: { targetId_sourcePostId: { targetId, sourcePostId: id } } });
      const mapping = await t.sourceTargetMapping.findUnique({ where: { sourceId_targetId: { sourceId: post.sourceId, targetId } }, select: { enabled: true } });
      if (!pub && !mapping?.enabled) throw new ConflictException('Profile đích chưa thuộc luồng của bài nguồn.');
      const comment = await t.sourceComment.findFirst({ where: { id: commentId, sourcePostId: id } });
      if (!comment) throw new NotFoundException('Bình luận không thuộc bài nguồn này.');
      const where = { destinationId_sourceCommentId: { destinationId: targetId, sourceCommentId: commentId } };
      const current = await t.publicationComment.findUnique({ where });
      if (current?.status === 'POSTED') throw new ConflictException('Bình luận này đã ghi nhận đăng.');
      const now = this.clock.now();
      const stale = !!current && +now - +current.updatedAt >= (current.status === 'QUEUED' ? COMMENT_QUEUE_MS : COMMENT_STALL_MS);
      const rolePlan = await t.commentRolePlan.findUnique({ where: rolePlanKey(id, targetId), select: { id: true, status: true } });
      if (rolePlan) {
        if (!current?.rolePlanId || rolePlan.status !== 'APPROVED' || ['draft', 'approve', 'omit'].includes(input.action)) {
          throw new ConflictException('Hãy sử dụng lịch phân vai đã duyệt cho bài đích này.');
        }
        if (input.action === 'send') {
          if (!comment.postedAt || !comment.postedAtExact) throw new ConflictException(roleTimeUnavailable);
          const next = await t.publicationComment.findFirst({ where: { rolePlanId: rolePlan.id, status: { notIn: ['POSTED', 'OMITTED'] } },
            orderBy: [{ rolePosition: 'asc' }, { id: 'asc' }], select: { id: true } });
          if (current.id !== next?.id || !current.scheduledAt || +current.scheduledAt > +now ||
            (current.status !== 'FAILED' && !(current.status === 'QUEUED' && stale))) {
            throw new ConflictException('Chỉ gửi lại bình luận đến lượt xử lý đã thất bại.');
          }
        } else if (input.action === 'posted' && !(current.status === 'UNKNOWN' || current.status === 'FAILED' || current.status === 'SENDING' && stale)) {
          throw new ConflictException('Chỉ đối chiếu bình luận đã được gửi hoặc từng thử gửi.');
        }
      }
      const inFlight = current?.status === 'QUEUED' || current?.status === 'SENDING';
      if (inFlight && !stale) throw new ConflictException('Worker đang xử lý bình luận này.');
      const uncertain = current?.status === 'UNKNOWN' || current?.status === 'SENDING';
      if (uncertain && input.action !== 'posted' && input.action !== 'confirmed_absent') {
        throw new ConflictException('Cần đối chiếu bình luận trên Facebook trước.');
      }
      const dest = facebookPostLink(pub?.permalink);
      if (input.action === 'send') {
        await this.queueCommentSend(t, { postId: id, sourceId: post.sourceId, targetId, pub, comment, current, now });
      } else if (input.action === 'confirmed_absent') {
        if (!current || !uncertain || !pub || !SUCCESS.includes(pub.status) || !dest) {
          throw new ConflictException('Chỉ xác nhận vắng sau khi đối chiếu lượt gửi chưa rõ kết quả trên bài đích.');
        }
        const updated = await t.publicationComment.updateMany({ where: { id: current.id, status: current.status, sendVersion: current.sendVersion },
          data: { status: 'FAILED', sendDetail: 'Đã đối chiếu và xác nhận bình luận chưa xuất hiện. Có thể gửi lại.', updatedAt: now } });
        if (!updated.count) throw new ConflictException('Lượt gửi đã thay đổi. Tải lại bài.');
      } else if (input.action === 'posted') {
        if (!current || (!uncertain && ![...COMMENT_SENDABLE_STATUSES, 'QUEUED'].includes(current.status)) || !pub || !SUCCESS.includes(pub.status)) {
          throw new ConflictException('Cần bình luận đã lưu và bài đích đã được xác nhận đăng.');
        }
        const actual = facebookUrl(input.permalink);
        // Store digits: links copied from notifications carry base64 ids, the worker's receipts carry digits.
        for (const key of ['comment_id', 'reply_comment_id']) {
          const value = facebookCommentId(actual?.searchParams.get(key));
          if (value) actual!.searchParams.set(key, value);
        }
        const commentId = actual?.searchParams.get('reply_comment_id') ?? actual?.searchParams.get('comment_id');
        if (!dest || !actual || postId(actual) !== dest.id || !commentId || !/^[A-Za-z0-9_:-]{1,150}$/.test(commentId)) {
          throw new BadRequestException('Dán liên kết trực tiếp tới bình luận trên đúng bài đích.');
        }
        if (comment.parentExternalId) {
          const parent = await t.publicationComment.findFirst({ where: { destinationId: targetId, status: 'POSTED',
            source: { externalId: comment.parentExternalId, sourcePostId: comment.sourcePostId } }, select: { permalink: true, externalId: true } });
          const parentUrl = facebookUrl(parent?.permalink);
          if (!parent || !actual.searchParams.get('reply_comment_id') ||
            ![facebookCommentId(parent.externalId), facebookCommentId(parentUrl?.searchParams.get('comment_id'))].includes(actual.searchParams.get('comment_id'))) {
            throw new ConflictException('Dán liên kết phản hồi trong nhánh của bình luận cha đã đăng.');
          }
        } else if (actual.searchParams.has('reply_comment_id')) {
          throw new ConflictException('Bình luận gốc cần đăng ở cấp đầu của bài đích.');
        }
        if (await t.publicationComment.findFirst({ where: { destinationId: targetId, externalId: commentId } })) {
          throw new ConflictException('Liên kết này đã được ghi nhận cho một bình luận.');
        }
        for (const key of [...actual.searchParams.keys()]) {
          if (!['id', 'story_fbid', 'fbid', 'v', 'comment_id', 'reply_comment_id'].includes(key)) actual.searchParams.delete(key);
        }
        actual.hash = '';
        const updated = await t.publicationComment.updateMany({ where: { id: current.id, status: current.status, sendVersion: current.sendVersion },
          data: { status: 'POSTED', externalId: commentId, permalink: actual.href, sendDetail: null, updatedAt: now } });
        if (!updated.count) throw new ConflictException('Lượt gửi đã thay đổi. Tải lại bài.');
        if (current.rolePlanId) {
          await advanceRoleCommentSchedule(t, { ...current, rolePlanId: current.rolePlanId }, now, now);
        }
      } else {
        const text = input.action === 'omit' ? current?.text ?? comment.text : commentReplayBody(removeAdvertisingLinks(input.text), comment.text);
        if (input.action !== 'omit' && !text) throw new BadRequestException('Nhập nội dung bình luận.');
        const authorTargetId = input.action === 'omit' ? current?.authorTargetId : input.authorTargetId;
        if (input.action !== 'omit' && !await t.targetAccount.findFirst({
          where: { id: input.authorTargetId, enabled: true, connector: { startsWith: 'fb-' } }, select: { id: true },
        })) throw new ConflictException('Chọn một profile Facebook đang bật.');
        const status = input.action === 'approve' ? 'APPROVED' : input.action === 'omit' ? 'OMITTED' : 'DRAFT';
        await t.publicationComment.upsert({ where, update: { status, text, authorTargetId, autoAuthor: false, sendDetail: null },
          create: { destinationId: targetId, sourceCommentId: commentId, status, text, authorTargetId } });
      }
      await audit(t, { entityType: 'source_post', entityId: id, action: 'comment_' + input.action, actor: actor.actor,
        at: this.clock.now(), data: { sourceCommentId: commentId, targetId, publicationId: pub?.id } });
      return { ok: true };
    });
  }

  /**
   * Queue scanned comments for one destination post, top-level comments first.
   * A reply is queued with its parent: the worker waits for the parent before sending it.
   */
  @Post('posts/:id/destinations/:targetId/comments/send')
  @Roles('operator')
  async sendComments(@Param('id', ParseUUIDPipe) id: string, @Param('targetId', ParseUUIDPipe) targetId: string,
    @Actor() actor: Principal) {
    return tx(this.db, async t => {
      await t.$queryRaw`SELECT id FROM source_posts WHERE id=${id}::uuid FOR UPDATE`;
      if (await t.commentRolePlan.findUnique({ where: rolePlanKey(id, targetId), select: { id: true } })) {
        throw new ConflictException('Hãy duyệt và theo dõi bình luận ở phần phân vai.');
      }
      const post = await t.sourcePost.findUnique({ where: { id }, select: { sourceId: true, archivedAt: true } });
      if (!post || post.archivedAt) throw new NotFoundException('Không tìm thấy bài hoặc bài đã chuyển vào thùng rác.');
      const pub = await t.publication.findUnique({ where: { targetId_sourcePostId: { targetId, sourcePostId: id } } });
      if (!pub || !SUCCESS.includes(pub.status) || !facebookPostLink(pub.permalink)) {
        throw new ConflictException('Cần bài đích đã đăng thành công và có liên kết trực tiếp.');
      }
      if (await activeKillSwitch(t, { sourceId: post.sourceId, targetId, connector: 'fb-web' })) {
        throw new ConflictException('Luồng đăng bình luận đang bị tạm dừng.');
      }
      const now = this.clock.now();
      await prepareCommentDrafts(t, id, [targetId], now);
      const comments = await t.sourceComment.findMany({ where: { sourcePostId: id }, orderBy: [{ position: 'asc' }, { id: 'asc' }],
        include: { replays: { where: { destinationId: targetId } } } });
      const byExternalId = new Map(comments.map(c => [c.externalId, c]));
      const depth = (comment: typeof comments[number]) => {
        let level = 0;
        for (let parent = comment.parentExternalId; parent && level < 50; parent = byExternalId.get(parent)?.parentExternalId ?? null) level++;
        return level;
      };
      // Stable sort: every level in thread order, parents before their replies.
      const ordered = comments.map(comment => ({ comment, level: depth(comment) })).sort((a, b) => a.level - b.level);
      const queuedParents = new Set<string>();
      const skipped: Array<{ commentId: string; text: string; reason: string }> = [];
      for (const { comment } of ordered) {
        const current = comment.replays[0];
        if (!current || !(COMMENT_SENDABLE_STATUSES.includes(current.status) ||
          current.status === 'QUEUED' && +now - +current.updatedAt >= COMMENT_QUEUE_MS)) continue;
        try {
          await this.queueCommentSend(t, { postId: id, sourceId: post.sourceId, targetId, pub, comment, current, now, queuedParents });
          queuedParents.add(comment.externalId);
        } catch (error) {
          if (!(error instanceof ConflictException)) throw error;
          skipped.push({ commentId: comment.id, text: commentBody(comment.text).slice(0, 80), reason: error.message });
        }
      }
      await audit(t, { entityType: 'source_post', entityId: id, action: 'comments_send_all', actor: actor.actor, at: now,
        data: { targetId, queued: queuedParents.size, skipped: skipped.length } });
      return { queued: queuedParents.size, skipped };
    }, 60_000);
  }

  /** Check one saved comment and queue it for the worker. */
  private async queueCommentSend(t: Tx, { postId: id, sourceId, targetId, pub, comment, current, now, queuedParents }: {
    postId: string; sourceId: string; targetId: string; now: Date; queuedParents?: Set<string>;
    pub: Prisma.PublicationGetPayload<object> | null;
    comment: { externalId: string; parentExternalId: string | null; text: string };
    current: Prisma.PublicationCommentGetPayload<object> | null;
  }) {
    if (!current || ![...COMMENT_SENDABLE_STATUSES, 'QUEUED'].includes(current.status) || !pub || !SUCCESS.includes(pub.status) || !facebookPostLink(pub.permalink)) {
      throw new ConflictException('Cần bình luận đã lưu và liên kết trực tiếp của bài đích.');
    }
    const text = current.rolePlanId ? current.text : commentReplayBody(removeAdvertisingLinks(current.text), comment.text);
    if (!text) throw new ConflictException('Bình luận chưa có nội dung để gửi.');
    const author = current.authorTargetId && await t.targetAccount.findFirst({ where: { id: current.authorTargetId, enabled: true, connector: 'fb-web', profile: { isNot: null } } });
    const target = await t.targetAccount.findUniqueOrThrow({ where: { id: targetId } });
    if (!author || !target.enabled) throw new ConflictException('Cần chọn hồ sơ Facebook đang bật và có trình duyệt đã đăng nhập.');
    for (const accountId of new Set([author.id, targetId])) {
      if (await activeKillSwitch(t, { sourceId, targetId: accountId, connector: 'fb-web' })) {
        throw new ConflictException('Luồng đăng bình luận đang bị tạm dừng.');
      }
    }
    const snapshot = (await t.contentVariant.findUnique({ where: { id: pub.variantId }, select: { snapshot: true } }))?.snapshot as PublishSnapshot | null;
    if (author.id !== targetId && (snapshot?.audience ?? target.audience) === 'ONLY_ME') {
      throw new ConflictException('Bài đích ở chế độ Chỉ mình tôi. Hồ sơ khác không thể bình luận.');
    }
    if (comment.parentExternalId && !queuedParents?.has(comment.parentExternalId)) {
      const parent = await t.publicationComment.findFirst({ where: { destinationId: targetId,
        source: { sourcePostId: id, externalId: comment.parentExternalId } }, select: { status: true, permalink: true } });
      if (parent?.status === 'OMITTED') {
        throw new ConflictException('Bình luận cha đã được bỏ qua trên bài đích nên phản hồi này không có chỗ để đăng.');
      }
      // A parent that is being sent is fine: the worker sends the reply once the parent is posted.
      const parentOnItsWay = parent?.status === 'QUEUED' || parent?.status === 'SENDING';
      if (!parentOnItsWay && (parent?.status !== 'POSTED' || !parent.permalink)) {
        throw new ConflictException('Chờ bình luận cha được ghi nhận trên bài đích.');
      }
    }
    const updated = await t.publicationComment.updateMany({ where: { id: current.id, status: current.status, sendVersion: current.sendVersion },
      data: { status: 'QUEUED', text, sendVersion: { increment: 1 }, sendDetail: null, updatedAt: now } });
    if (!updated.count) throw new ConflictException('Lượt gửi đã thay đổi. Tải lại bài.');
    await enqueue(t, Q.CommentPublish, { replayId: current.id, sendVersion: current.sendVersion + 1 });
  }

  @Patch('posts/:id/destinations/:targetId/permalink')
  @Roles('operator')
  async confirmPublishedLink(@Param('id', ParseUUIDPipe) id: string, @Param('targetId', ParseUUIDPipe) targetId: string,
    @Body() body: unknown, @Actor() actor: Principal) {
    const input = parse(z.object({ permalink: z.string().trim().url().max(2000) }), body);
    const link = facebookPostLink(input.permalink);
    if (!link) throw new BadRequestException('Dán liên kết trực tiếp tới bài đã đăng trên profile đích.');
    const { url, id: externalId } = link;
    return tx(this.db, async t => {
      await t.$queryRaw`SELECT id FROM target_accounts WHERE id=${targetId}::uuid FOR UPDATE`;
      await t.$queryRaw`SELECT id FROM source_posts WHERE id=${id}::uuid FOR SHARE`;
      const pub = await t.publication.findUnique({ where: { targetId_sourcePostId: { targetId, sourcePostId: id } }, include: { post: true } });
      if (!pub || !SUCCESS.includes(pub.status) || pub.post.archivedAt) throw new ConflictException('Bài đích chưa được xác nhận đăng.');
      if (facebookPostLink(pub.permalink)) throw new ConflictException('Bài đích đã có liên kết trực tiếp.');
      const source = facebookUrl(pub.post.permalink);
      if (pub.post.externalId === externalId || (source && postId(source) === externalId)
        || await t.sourcePostAlias.findFirst({ where: { sourcePostId: id, externalId }, select: { externalId: true } })) {
        throw new BadRequestException('Dán liên kết của bài đích.');
      }
      if (await t.publication.findFirst({ where: { targetId, id: { not: pub.id }, OR: [{ externalPostId: externalId }, { permalink: url.href }] } })) {
        throw new ConflictException('Liên kết này đã được ghi nhận cho một bài khác.');
      }
      const update = await t.publication.updateMany({ where: { id: pub.id, status: pub.status, permalink: pub.permalink },
        data: { permalink: url.href, externalPostId: externalId } });
      if (!update.count) throw new ConflictException('Bài đã thay đổi. Tải lại trang.');
      await audit(t, { entityType: 'publication', entityId: pub.id, action: 'operator_confirmed_permalink', actor: actor.actor,
        at: this.clock.now(), data: { permalink: url.href } });
      return { ok: true };
    });
  }

  @Post('posts/:id/destinations/:targetId/confirm-share')
  @Roles('operator')
  async confirmShare(@Param('id', ParseUUIDPipe) id: string, @Param('targetId', ParseUUIDPipe) targetId: string,
    @Body() body: unknown, @Actor() actor: Principal) {
    const input = parse(z.object({ permalink: z.string().trim().url().max(1000) }), body);
    const link = facebookPostLink(input.permalink);
    if (!link) throw new BadRequestException('Dán liên kết trực tiếp tới bài đã chia sẻ trên profile đích.');
    const { url: observed, id: externalId } = link;
    const now = this.clock.now();
    return tx(this.db, async t => {
      const [locked] = await t.$queryRaw<Array<{ id: string }>>`SELECT id FROM target_accounts WHERE id=${targetId}::uuid FOR UPDATE`;
      if (!locked) throw new NotFoundException('Không tìm thấy profile đích.');
      await t.$queryRaw`SELECT id FROM source_posts WHERE id=${id}::uuid FOR SHARE`;
      const post = await t.sourcePost.findUnique({ where: { id } });
      if (!post?.latestRevisionId || post.archivedAt) throw new NotFoundException('Không tìm thấy bài nguồn hoặc bài đã chuyển vào thùng rác.');
      const variant = await t.contentVariant.findFirst({ where: { sourcePostId: id, targetId, status: 'NEEDS_REVIEW', revisionId: post.latestRevisionId },
        select: { id: true, contentType: true, revision: { select: { raw: true } } } });
      const original = facebookUrl((variant?.revision.raw as { sharedPermalink?: string } | null)?.sharedPermalink);
      if (!variant || !original) throw new ConflictException('Bài này chưa có bản chờ duyệt để chia sẻ trực tiếp.');
      const source = facebookUrl(post.permalink);
      if (externalId === post.externalId || externalId === postId(original) || (source && postId(source) === externalId)
        || await t.sourcePostAlias.findFirst({ where: { sourcePostId: id, externalId }, select: { externalId: true } })) {
        throw new BadRequestException('Dán liên kết bài mới trên profile đích thay cho bài gốc.');
      }
      const existing = await t.publication.findFirst({ where: { targetId, OR: [{ sourcePostId: id }, { externalPostId: externalId }] }, select: { id: true } });
      if (existing) throw new ConflictException('Bài hoặc liên kết này đã có lượt đăng trong SeedingSys.');
      const pub = await t.publication.create({ data: { targetId, sourcePostId: id, variantId: variant.id, externalPostId: externalId,
        workflow: workflowFor(variant.contentType) ?? 'STANDARD', contentType: variant.contentType, status: 'OPERATOR_CONFIRMED',
        permalink: observed.href, snapshotHash: hashObject({ targetId, variantId: variant.id, permalink: observed.href }),
        verifiedAt: now, lastReason: 'operator_native_share',
      } });
      await closeVariantReviewTasks(t, variant.id, actor.actor, now, 'operator_native_share');
      await audit(t, { entityType: 'publication', entityId: pub.id, action: 'operator_native_share', actor: actor.actor, at: now, data: { permalink: observed.href } });
      return { publicationId: pub.id };
    });
  }
}

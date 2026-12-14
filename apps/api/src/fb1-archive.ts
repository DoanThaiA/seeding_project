import { BadRequestException, ConflictException, NotFoundException, StreamableFile } from '@nestjs/common';
import { FB1_EXPORT_MAX_POSTS, Fb1Archive, INCOMPLETE_FLAGS, ProfileDetailsSnapshot, SourceProfileArtwork } from '@seedingsys/contracts';
import type { Db } from '@seedingsys/db';
import { commentBody, facebookSourceUrl, facebookUrl, isFacebookTimelineReader } from '@seedingsys/domain';
import type { ObjectStore } from '@seedingsys/storage';
import { Zip, ZipPassThrough } from 'fflate';
import { Readable } from 'node:stream';
import { z } from 'zod';
import { parse } from './util';

const postSelection = z.array(z.string().uuid()).min(1).max(FB1_EXPORT_MAX_POSTS);
const extensions: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'video/mp4': 'mp4',
};

interface ArchiveFile {
  path: string;
  key: string;
  bytes: bigint;
}

async function* writeArchive(store: ObjectStore, manifest: Buffer, files: Iterable<ArchiveFile>) {
  const output: Uint8Array[] = [];
  const zip = new Zip((error, data) => {
    if (error) throw error;
    if (data.length) output.push(data);
  });
  const index = new ZipPassThrough('manifest.json');
  zip.add(index);
  index.push(manifest, true);
  yield* output.splice(0);
  for (const file of files) {
    const member = new ZipPassThrough(file.path);
    zip.add(member);
    const stream = await store.open(file.key);
    for await (const bytes of stream) {
      member.push(bytes, false);
      yield* output.splice(0);
    }
    member.push(new Uint8Array(), true);
    yield* output.splice(0);
  }
  zip.end();
  yield* output.splice(0);
}

export async function exportFb1(db: Db, store: ObjectStore, sourceId: string, selection: unknown, now: Date) {
  const ids = [...new Set(parse(postSelection, typeof selection === 'string' ? [selection] : selection))];
  const source = await db.source.findUnique({ where: { id: sourceId } });
  if (!source) throw new NotFoundException('Không tìm thấy hồ sơ A.');
  const link = facebookSourceUrl(source.externalRef);
  if (!link || !isFacebookTimelineReader(source.connector)) throw new BadRequestException('Chọn một hồ sơ nguồn Facebook.');
  const scanKey = { sourceId, sourceRef: source.externalRef, connector: source.connector, resetGeneration: source.resetGeneration };
  const [posts, scans] = await Promise.all([
    db.sourcePost.findMany({
      where: { id: { in: ids }, sourceId, resetGeneration: source.resetGeneration, archivedAt: null },
      include: { comments: { orderBy: [{ position: 'asc' }, { id: 'asc' }] },
        commentScans: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 } },
      orderBy: [{ postedAt: 'asc' }, { firstSeenAt: 'asc' }, { id: 'asc' }],
    }),
    db.sourceProfileScan.findMany({ where: scanKey, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { snapshot: true, artwork: true } }),
  ]);
  if (posts.length !== ids.length) throw new NotFoundException('Có bài đã chọn không còn trong kho của hồ sơ này.');
  const [revisions, profileAssets] = await Promise.all([
    db.sourcePostRevision.findMany({
      where: { id: { in: posts.flatMap(post => post.latestRevisionId ?? []) } },
      include: { assets: { orderBy: { position: 'asc' }, include: { asset: true } } },
    }),
    db.asset.findMany({
      where: { id: { in: scans.flatMap(scan => {
        const artwork = SourceProfileArtwork.safeParse(scan.artwork).data;
        return [artwork?.avatar, artwork?.cover].filter((id): id is string => !!id);
      }) }, status: 'STORED' },
    }),
  ]);
  const revisionsById = new Map(revisions.map(revision => [revision.id, revision]));
  const profileAssetsById = new Map(profileAssets.map(asset => [asset.id, asset]));
  const files = new Map<string, ArchiveFile>();
  const attach = (asset: typeof profileAssets[number] | undefined) => {
    if (!asset?.objectKey || asset.status !== 'STORED' || (asset.kind !== 'image' && asset.kind !== 'video')) return null;
    const mime = asset.mime ?? 'application/octet-stream';
    const path = 'media/' + asset.id + '.' + (extensions[mime] ?? 'bin');
    files.set(asset.id, { path, key: asset.objectKey, bytes: asset.bytes ?? 0n });
    return { id: asset.id, kind: asset.kind, mime, path, playerPath: '/bff/assets/' + asset.id + '/content', checksum: asset.checksum };
  };
  const profileImage = (kind: 'avatar' | 'cover') => {
    for (const scan of scans) {
      const id = SourceProfileArtwork.safeParse(scan.artwork).data?.[kind];
      const asset = id && profileAssetsById.get(id);
      if (asset) return attach(asset);
    }
    return null;
  };
  const manifest = Fb1Archive.parse({
    format: 'fb1', version: 1, exportedAt: now.toISOString(),
    profile: { code: source.code, name: source.name, link: link.href,
      details: scans.map(scan => ProfileDetailsSnapshot.safeParse(scan.snapshot).data).find(Boolean) ?? null,
      avatar: profileImage('avatar'), cover: profileImage('cover') },
    posts: posts.map(post => {
      const revision = post.latestRevisionId && revisionsById.get(post.latestRevisionId);
      if (!revision) throw new ConflictException('Bài đã chọn chưa có nội dung để xuất.');
      const media = revision.assets.flatMap(({ position, asset }) => {
        const file = attach(asset);
        return file ? [{ ...file, position }] : [];
      });
      const [scan] = post.commentScans;
      const commentIds = new Set(post.comments.map(comment => comment.externalId));
      return {
        id: post.externalId, link: facebookUrl(post.permalink)?.href ?? null, postedAt: post.postedAt?.toISOString() ?? null,
        caption: revision.text, type: post.contentType, albumTitle: revision.albumTitle, pinned: post.isPinned, shared: post.isShared,
        media, comments: post.comments.map(comment => ({
          id: comment.externalId, parentId: comment.parentExternalId, text: commentBody(comment.text),
          link: facebookUrl(comment.permalink)?.href ?? null, authorName: comment.authorName, authorId: comment.authorExternalId,
          authorLink: comment.authorProfileUrl ? facebookSourceUrl(comment.authorProfileUrl)?.href ?? null : null,
          isPostAuthor: comment.isPostAuthor,
          postedAt: comment.postedAt?.toISOString() ?? null, postedAtExact: comment.postedAtExact,
        })),
        quality: { flags: z.array(z.enum(INCOMPLETE_FLAGS)).catch([]).parse(revision.incomplete),
          mediaStatus: revision.mediaStatus, missingMedia: revision.assets.length - media.length,
          comments: scan ? { status: scan.status, expected: scan.expectedCount, lastRead: scan.readCount,
            missingParents: post.comments.filter(row => row.parentExternalId && !commentIds.has(row.parentExternalId)).length } : null },
      };
    }),
  });
  const json = Buffer.from(JSON.stringify(manifest, null, 2));
  const size = [...files.values()].reduce((total, file) => total + file.bytes + 256n, BigInt(json.length) + 256n);
  if (size >= 0xffffffffn) throw new BadRequestException('Gói ZIP quá lớn. Chọn ít bài hơn để tải xuống.');
  return new StreamableFile(Readable.from(writeArchive(store, json, files.values())), {
    type: 'application/zip', disposition: 'attachment; filename="fb1-' + source.code.replace(/[^a-z\d-]/gi, '') + '.zip"',
  });
}

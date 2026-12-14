import { PERSONA_INSIGHT_KIND, PersonaInsightRecord, PersonaWallSnapshot, SUCCESS, SyncedProfileDetails } from '@seedingsys/contracts';
import { roleTargetFilter, type Db } from '@seedingsys/db';

export async function loadCommentPersonas(db: Db, targetIds?: string[]) {
  const targets = await db.targetAccount.findMany({
    where: { ...roleTargetFilter, ...(targetIds && { id: { in: targetIds } }) },
    orderBy: { code: 'asc' },
    select: { id: true, code: true, name: true, externalId: true, profileDetails: true,
      browserRuns: { where: { kind: { in: ['persona', PERSONA_INSIGHT_KIND] }, status: 'DONE' },
        orderBy: { createdAt: 'desc' }, take: 10, select: { kind: true, results: true } },
      publications: { where: { status: { in: [...SUCCESS] } }, orderBy: { createdAt: 'desc' }, take: 2,
        select: { variant: { select: { caption: true } } } },
    },
  });
  const personas = targets.map(target => {
    const saved = SyncedProfileDetails.safeParse(target.profileDetails).data;
    const profile = saved?.targetExternalId === target.externalId ? saved.snapshot : null;
    const wall = target.browserRuns.filter(run => run.kind === 'persona')
      .map(run => PersonaWallSnapshot.safeParse(run.results).data)
      .find(snapshot => snapshot?.targetExternalId === target.externalId && snapshot.posts.length);
    // Bản tóm tắt AI giúp AI chọn đúng nhân vật cho từng bình luận.
    const insight = target.browserRuns.filter(run => run.kind === PERSONA_INSIGHT_KIND)
      .map(run => PersonaInsightRecord.safeParse(run.results).data)
      .find(record => record?.targetExternalId === target.externalId) ?? null;
    const posts = wall?.posts.map(post => post.caption) ?? target.publications.map(row => row.variant.caption ?? '');
    return { code: target.code, name: (profile?.name ?? target.name).slice(0, 160),
      bio: profile?.bio?.slice(0, 300) ?? null, intro: profile?.intro.slice(0, 3).map(item => item.slice(0, 160)) ?? [],
      posts: posts.filter(caption => caption.trim()).slice(0, 2).map(caption => caption.slice(0, 400)),
      profile: insight ? { occupation: insight.occupation, gender: insight.gender, ageRange: insight.ageRange,
        location: insight.location, interests: insight.interests, traits: insight.traits, voice: insight.voice,
        topics: insight.topics, avoid: insight.avoid, summary: insight.summary, confidence: insight.confidence } : null,
    };
  });
  return { targets, personas };
}

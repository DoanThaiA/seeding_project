'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { ActionButton, bff, useSubmit } from '@/components/client';
import { fmtCommentTime } from '@/lib/format';
import type { CommentRoleResult } from '@seedingsys/contracts';
import type { SourceComment } from './types';
import styles from './library.module.css';

type RoleView = {
  plan: { id: string; status: string; requestedAt: string; approvedAt: string | null; error: string | null; stale: boolean;
    result: CommentRoleResult | null;
    replays: Array<{ sourceCommentId: string; status: string; scheduledAt: string | null; sendDetail: string | null;
      updatedAt: string; text: string }> } | null;
  targets: Array<{ id: string; code: string; name: string }>;
  scan: { status: string; detail: string | null; readCount: number; expectedCount: number | null } | null;
  ready: boolean;
  onlyOwner: boolean;
};
const REPLAY = { APPROVED: 'Đã lên lịch', QUEUED: 'Chờ worker', SENDING: 'Đang gửi', POSTED: 'Đã ghi nhận đăng',
  FAILED: 'Cần gửi lại', UNKNOWN: 'Cần đối chiếu', OMITTED: 'Đã bỏ qua' } as Record<string, string>;
const GENDER = { FEMALE: 'Nữ', MALE: 'Nam', UNKNOWN: 'Chưa rõ' };

function delayText(ms: number) {
  if (ms === 0) return 'Ngay sau khi duyệt';
  let seconds = Math.round(ms / 1000);
  const days = Math.floor(seconds / 86400);
  seconds %= 86400;
  const hours = Math.floor(seconds / 3600);
  seconds %= 3600;
  const minutes = Math.floor(seconds / 60);
  return '+' + ([days && `${days} ngày`, hours && `${hours} giờ`, minutes && `${minutes} phút`, seconds % 60 && `${seconds % 60} giây`]
    .filter(Boolean).join(' ') || 'dưới 1 giây');
}

export function CommentRolesPanel({ postId, targetId, targetCode, comments, scanning, scanUpdatedAt, canPrepare, canApprove, managed,
  renderReconciliation }: {
  postId: string; targetId: string; targetCode: string; comments: SourceComment[]; scanning: boolean;
  scanUpdatedAt?: string; canPrepare: boolean; canApprove: boolean; managed: boolean;
  renderReconciliation: (comment: SourceComment) => ReactNode;
}) {
  const path = `library/posts/${postId}/destinations/${targetId}/comment-roles`;
  const [view, setView] = useState<RoleView>();
  const [loadError, setLoadError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [visible, setVisible] = useState(20);
  const [edits, setEdits] = useState<{ version: string; targets: Record<string, string>; partial: boolean }>();
  const submit = useSubmit();
  const plan = view?.plan;
  const generating = plan?.status === 'QUEUED' || plan?.status === 'RUNNING';
  const active = plan?.status === 'APPROVED';
  const editing = plan?.status === 'READY';
  const stale = plan?.stale ?? false;
  const approved = !!plan?.approvedAt;
  const stopped = plan?.status === 'STOPPED';
  const version = plan?.requestedAt ?? '';
  const currentEdits = edits?.version === version ? edits : undefined;
  const sourceRows = useMemo(() => new Map(comments.map(row => [row.id, row])), [comments]);
  useEffect(() => {
    const controller = new AbortController();
    const fetchPlan = async () => {
      try {
        const response = await fetch('/bff/' + path, { cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error();
        const result = await response.json() as RoleView;
        if (!controller.signal.aborted) {
          setView(result);
          setLoadError('');
        }
      } catch {
        if (!controller.signal.aborted) setLoadError('Chưa tải được bản phân vai.');
      }
    };
    void fetchPlan();
    const timer = generating || active || scanning ? setInterval(() => void fetchPlan(), generating || scanning ? 2500 : 5000) : null;
    return () => { controller.abort(); if (timer) clearInterval(timer); };
  }, [path, refresh, generating, active, managed, scanning, scanUpdatedAt]);

  const options = view?.targets.filter(target => target.id !== targetId) ?? [];
  const targets = new Map(view?.targets.map(target => [target.id, target]));
  const replays = new Map(plan?.replays.map(row => [row.sourceCommentId, row]));
  const next = active ? plan?.replays.find(row => row.status !== 'POSTED' && row.status !== 'OMITTED') : undefined;
  const blocker = next?.status === 'FAILED' || next?.status === 'UNKNOWN' ? next : undefined;
  const blockerSource = blocker ? sourceRows.get(blocker.sourceCommentId) : undefined;
  const heldCount = blocker ? plan?.replays.filter(row => row.status === 'APPROVED').length ?? 0 : 0;
  const selectableAuthors = new Set<string>();
  const parents = new Set<string>();
  const rows = (plan?.result?.assignments ?? []).map(row => {
    const source = sourceRows.get(row.commentId);
    const chosen = currentEdits?.targets[row.authorKey] || row.targetId;
    const selectable = !row.isPostAuthor && row.position !== null && !selectableAuthors.has(row.authorKey) && !view?.onlyOwner;
    if (selectable) selectableAuthors.add(row.authorKey);
    const state = editing && row.position !== null ? (row.delayMs !== null && chosen && targets.has(chosen) && (!view?.onlyOwner || row.isPostAuthor) &&
      (!source?.parentExternalId || parents.has(source.parentExternalId)) ? 'READY' : 'BLOCKED') : row.state;
    if (source && (state === 'READY' || state === 'POSTED' && source.replays.some(replay => replay.destinationId === targetId && !!replay.permalink))) {
      parents.add(source.externalId);
    }
    return { row, chosen, selectable, state, source, replay: replays.get(row.commentId) };
  });
  const readyCount = rows.filter(row => row.state === 'READY').length;
  const assignedCount = rows.filter(({ row, chosen }) => row.position !== null && chosen && targets.has(chosen)).length;
  const blockedCount = rows.filter(row => row.state === 'BLOCKED').length;
  const missingTimeCount = rows.filter(({ source, row, replay }) => source && (!source.postedAt || source.postedAtExact !== true) &&
    row.state !== 'OMITTED' && row.state !== 'POSTED' && replay?.status !== 'POSTED').length;
  const postedCount = rows.filter(({ state, replay }) => state === 'POSTED' || replay?.status === 'POSTED').length;
  const omittedCount = rows.filter(row => row.state === 'OMITTED').length;
  const needsPartial = blockedCount > 0 || view?.scan?.status !== 'COMPLETE';
  const changeEdits = (targets: Record<string, string>, partial = false) => setEdits({ version, targets, partial });

  return <div className={styles.rolePanel}>
    <div className={styles.comparisonHeading}>
      <h3>Phân vai bình luận cho {targetCode}</h3>
      {canPrepare && <button type="button" disabled={submit.pending || !comments.length || generating || active}
        onClick={() => submit.run(async () => {
          const result = await bff('POST', path);
          if (result.ok) { setVisible(20); setEdits(undefined); setRefresh(n => n + 1); }
          return result;
        }, 'Đã yêu cầu phân vai.')}>{generating ? 'Đang phân vai bằng LLM…' : plan?.result ? 'Phân vai lại' : 'Phân vai bình luận'}</button>}
      {active && canApprove && <ActionButton path={path + '/stop'}
        confirm="Dừng các bình luận chưa đăng để có thể phân vai lại?">Dừng lịch</ActionButton>}
    </div>
    {loadError && <p className="err" role="alert">{loadError} <button type="button" onClick={() => setRefresh(n => n + 1)}>Tải lại</button></p>}
    {plan?.error && <p className="err" role="alert">{plan.error}</p>}
    {submit.error && <p className="err" role="alert">{submit.error}</p>}
    {submit.done && <p className="okmsg" role="status">{submit.done}</p>}
    {generating && <p className="muted" role="status">Đang đối chiếu từng người bình luận với hồ sơ B.</p>}
    {scanning && !active && <p className="muted" role="status">{comments.length
      ? 'Có thể phân vai cho các bình luận đã lưu. Chờ quét xong để duyệt lịch.'
      : 'Chờ Facebook trả về bình luận đầu tiên để phân vai.'}</p>}
    {stopped && <p className="muted" role="status">Đã dừng lịch. Có thể phân vai lại các bình luận chưa đăng.</p>}
    {blocker && <div className={styles.progress}>
      <div role="status">
        <strong>{blocker.status === 'FAILED' ? 'Lịch đang chờ gửi lại bình luận trước' : 'Lịch đang chờ đối chiếu bình luận trước'}</strong>
        {heldCount > 0 && <p>{heldCount} bình luận tiếp theo vẫn chờ, kể cả khi đã qua giờ hẹn.</p>}
        {blocker.sendDetail && <span>{blocker.sendDetail}</span>}
      </div>
      {canApprove && blocker.status === 'UNKNOWN' && blockerSource && <details>
        <summary>Đối chiếu bình luận đang giữ lịch</summary>
        {renderReconciliation(blockerSource)}
      </details>}
      {canApprove && blocker.status === 'FAILED' && blockerSource?.postedAtExact === true && <ActionButton method="PATCH"
        path={`library/posts/${postId}/destinations/${targetId}/comments/${blocker.sourceCommentId}`} body={{ action: 'send' }}
        confirm="Gửi lại bình luận đã lưu và tiếp tục lịch sau khi xác minh?"
        onDone={() => setRefresh(n => n + 1)}>Gửi lại bình luận</ActionButton>}
    </div>}
    {!!rows.length && <>
      <p className="muted">{rows.length} mục{editing && ` · ${assignedCount} đã có vai`}{!stopped && ` · ${approved ? readyCount - rows.filter(({ state, replay }) =>
        state === 'READY' && replay?.status === 'POSTED').length : readyCount}${approved ? ' còn trong lịch' : ' có thể lên lịch'}`}
        {' · '}{postedCount} đã đăng · {blockedCount} chưa thể đăng{omittedCount ? ` · ${omittedCount} đã bỏ qua` : ''}</p>
      <p className="muted">{plan?.approvedAt ? `Đã duyệt lúc ${fmtCommentTime(plan.approvedAt)}. ` : ''}
        Lịch bắt đầu từ lúc duyệt và giữ khoảng cách giữa các bình luận gốc. Nếu một lượt gửi trễ, các lượt sau dời theo. Phản hồi chờ xác minh bình luận cha.</p>
      {missingTimeCount > 0 && <p className="muted">{missingTimeCount} mục còn thiếu thời điểm gốc chính xác.
        {editing ? ' Bạn vẫn có thể chọn vai. Quét lại bình luận để có dữ liệu lên lịch.' : ' Quét lại để kiểm tra các mục này.'}</p>}
      {editing && stale && <p className="err" role="status">Dữ liệu bình luận đã thay đổi sau khi tạo bản này. Bấm Phân vai lại trước khi duyệt.</p>}
      {!scanning && view?.scan?.status !== 'COMPLETE' && <div className={styles.progress} role="status">
        <strong>Kết quả quét chưa được xác nhận đầy đủ</strong>
        {view?.scan?.status === 'PARTIAL' ? <>
          <span>Lượt gần nhất đọc được {view.scan.readCount} bình luận{view.scan.expectedCount === null
            ? '. Lượt quét chưa đọc được tổng số từ Facebook.' : ` trên ${view.scan.expectedCount} bình luận Facebook báo.`}</span>
          {comments.length > view.scan.readCount && <span>Kho đang giữ {comments.length} bình luận, gồm
            {' '}{comments.length - view.scan.readCount} mục từ các lượt trước.</span>}
        </> : <span>Kho đang giữ {comments.length} bình luận.</span>}
        {view?.scan?.detail && <small>{view.scan.detail}</small>}
      </div>}
      {editing && !view?.ready && <p className="muted">Cần xác minh liên kết bài đã đăng trên {targetCode} trước khi duyệt.</p>}
      <ol className={styles.roleRows}>
        {rows.slice(0, visible).map(({ row, source, chosen, selectable, state, replay }) => <li key={row.commentId}>
          <div className={styles.roleRowHeader}>
            <strong>{source?.authorName ?? 'Người bình luận chưa xác định'}</strong>
            {row.isPostAuthor ? <small>Tác giả bài gốc</small> : <small>Giới tính ước đoán · {GENDER[row.gender]}</small>}
            {source?.parentExternalId && <small>Phản hồi</small>}
            <small>{source?.postedAt ? `Gốc · ${source.postedAtExact !== true ? 'khoảng ' : ''}${fmtCommentTime(source.postedAt, source.postedAtExact === true)}` : 'Gốc · Thiếu thời điểm'}</small>
          </div>
          {(replay?.text || source?.text) && <p className={styles.roleQuote}>{replay?.text ?? source?.originalText ?? source?.text}</p>}
          <div className={styles.roleRowHeader}>
            {editing && selectable && canApprove && options.length > 0 ? <label>Hồ sơ B
              <select value={chosen ?? ''} onChange={event => {
                const next = { ...currentEdits?.targets };
                if (event.target.value) next[row.authorKey] = event.target.value;
                else delete next[row.authorKey];
                changeEdits(next);
              }}>
                <option value="">{row.targetId ? 'Vai đề xuất' : 'Chọn vai'}</option>
                {options.map(target => <option key={target.id} value={target.id}>{target.code} · {target.name}</option>)}
              </select>
            </label> : <span>{chosen ? targets.get(chosen)?.code ?? (row.isPostAuthor ? targetCode : 'Hồ sơ đã lưu') : 'Chưa có vai'}</span>}
            <small>{replay ? (replay.status === 'APPROVED' && blocker ? 'Chờ xử lý lượt trước' : REPLAY[replay.status] ?? replay.status)
              : state === 'POSTED' ? 'Đã ghi nhận đăng' : state === 'OMITTED' ? 'Đã bỏ qua'
                : state === 'BLOCKED' ? (chosen && row.scheduleIssue ? 'Có vai · Chưa thể lên lịch' : 'Chưa thể đăng') : 'Có thể lên lịch'}</small>
            {replay?.scheduledAt ? <small>{replay.status === 'APPROVED' && blocker ? 'Giờ đã hẹn' : 'Lịch'} · {fmtCommentTime(replay.scheduledAt)}</small>
              : !approved && row.delayMs !== null && state === 'READY' && <small>Lịch · {delayText(row.delayMs)}</small>}
            {replay?.status === 'POSTED' && <small>Xác minh · {fmtCommentTime(replay.updatedAt)}</small>}
          </div>
          <small className="muted">{currentEdits?.targets[row.authorKey] && editing ? 'Vai do người duyệt chọn.' : row.reason}</small>
          {row.scheduleIssue && <small className="muted">{row.scheduleIssue}</small>}
        </li>)}
      </ol>
      {visible < rows.length && <button type="button" onClick={() => setVisible(n => n + 20)}>Hiện thêm vai bình luận</button>}
      {editing && canApprove && <div className={styles.actions}>
        {needsPartial && readyCount > 0 && <label><input type="checkbox" checked={!!currentEdits?.partial}
          onChange={event => changeEdits(currentEdits?.targets ?? {}, event.target.checked)} /> Xác nhận duyệt phần đã sẵn sàng</label>}
        <button type="button" className="primary"
          disabled={submit.pending || scanning || stale || !view?.ready || !readyCount || needsPartial && !currentEdits?.partial}
          onClick={() => submit.run(async () => {
            const result = await bff('POST', path + '/approve', { requestedAt: version, allowPartial: !!currentEdits?.partial,
              overrides: Object.entries(currentEdits?.targets ?? {}).map(([authorKey, targetId]) => ({ authorKey, targetId })) });
            if (result.ok) setRefresh(n => n + 1);
            return result;
          }, 'Đã duyệt lịch đăng bình luận.')}>Duyệt và lên lịch đăng ({readyCount})</button>
      </div>}
    </>}
  </div>;
}

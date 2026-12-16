'use client';

import { useState } from 'react';
import { bff, useSubmit } from '@/components/client';

export function GroupPostVerifyButton({ id, checking }: { id: string; checking: boolean }) {
  const submit = useSubmit();
  return <>
    <button type="button" className="sm" disabled={checking || submit.pending}
      onClick={() => submit.run(() => bff('POST', `group-posts/${id}/verify`))}>
      {checking || submit.pending ? 'Đang kiểm tra…' : 'Kiểm tra lại trên Facebook'}
    </button>
    {submit.error && <p className="err" role="alert">{submit.error}</p>}
  </>;
}

export function GroupPostConfirmationForm({ id, pendingApproval }: { id: string; pendingApproval: boolean }) {
  const submit = useSubmit();
  const [status, setStatus] = useState('');
  return <details>
    <summary>Xác nhận sau khi kiểm tra Facebook</summary>
    <form className="workflow-form" onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      submit.run(() => bff('POST', `group-posts/${id}/confirm`, {
        status, ...(status === 'POSTED' ? { permalink: fields.get('permalink') } : {}),
      }), 'Đã lưu kết quả.');
    }}>
      <label>Kết quả kiểm tra
        <select required value={status} onChange={event => setStatus(event.target.value)} disabled={submit.pending}>
          <option value="">Chọn kết quả</option>
          <option value="POSTED">Đã thấy bài trong group</option>
          {!pendingApproval && <option value="PENDING_APPROVAL">Facebook báo chờ duyệt</option>}
          <option value="FAILED">Đã kiểm tra và xác nhận bài chưa đăng</option>
        </select>
      </label>
      {status === 'POSTED' && <label>Link bài viết trong group
        <input name="permalink" required type="url" maxLength={2000} disabled={submit.pending} />
      </label>}
      <button type="submit" className="sm" disabled={!status || submit.pending}>
        {submit.pending ? 'Đang lưu…' : 'Lưu kết quả'}
      </button>
      {submit.error && <p className="err" role="alert">{submit.error}</p>}
    </form>
  </details>;
}

export function GroupPostCancelButton({ id }: { id: string }) {
  const submit = useSubmit();
  return <>
    <button type="button" className="sm danger" disabled={submit.pending}
      onClick={() => { if (confirm('Huỷ bài đăng này? Lượt dùng sẽ được hoàn lại.')) submit.run(() => bff('POST', `group-posts/${id}/cancel`)); }}>
      {submit.pending ? 'Đang huỷ…' : 'Huỷ'}
    </button>
    {submit.error && <p className="err" role="alert">{submit.error}</p>}
  </>;
}

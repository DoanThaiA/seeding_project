'use client';

import { bff, useSubmit } from '@/components/client';

export function SourcePostScanForm({ sourceId, busy }: { sourceId: string; busy: boolean }) {
  const submit = useSubmit();
  return <details>
    <summary>Quét một bài theo link</summary>
    <form onSubmit={event => {
      event.preventDefault();
      const url = new FormData(event.currentTarget).get('postUrl');
      submit.run(() => bff('POST', `sources/${sourceId}/profile-scan`, { postUrl: url }), 'Đã tạo lượt quét bài.');
    }}>
      <label className="field">Link bài viết của hồ sơ này
        <input type="url" name="postUrl" required maxLength={2000} />
      </label>
      <button type="submit" disabled={busy || submit.pending}>{submit.pending ? 'Đang gửi…' : 'Quét bài'}</button>
      {submit.error && <p className="err" role="alert">{submit.error}</p>}
      {submit.done && <p role="status">{submit.done}</p>}
    </form>
  </details>;
}

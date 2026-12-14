'use client';

import { useState } from 'react';

export function SourceExportForm({ sourceId }: { sourceId: string }) {
  const [error, setError] = useState(false);
  return <form id="fb1-export" method="get" action={`/bff/sources/${sourceId}/profile-scan/export`} onSubmit={event => {
    const empty = !new FormData(event.currentTarget).has('post');
    setError(empty);
    if (empty) event.preventDefault();
  }}>
    <button type="submit">Xuất các bài đã chọn (.zip)</button>
    {error && <p role="alert" className="err">Chọn ít nhất một bài để xuất.</p>}
  </form>;
}

'use client';

import { useState, type FormEvent } from 'react';
import { CUSTOMER_TOOL_LABELS, CUSTOMER_TOOLS, QUOTA_PERIOD_LABELS, QUOTA_PERIODS, TOOL_METER_KEYS, TOOL_METERS,
  type CustomerTool, type QuotaPeriod, type ToolMeter, type ToolUserView } from '@seedingsys/contracts';
import { bff, useSubmit } from '@/components/client';
import { Badge, Empty } from '@/components/ui';
import { fmtTime } from '@/lib/format';

export interface OwnedTarget { id: string; code: string; name: string; enabled: boolean; ownerId: string | null }

const ROLE_LABELS = { ADMIN: 'Quản trị', USER: 'Người dùng' } as const;

function usageText(row: ToolUserView['usage'][number]) {
  return row.limit === null ? `${row.used} · không giới hạn` : `${row.used}/${row.limit} ${QUOTA_PERIOD_LABELS[row.period!]}`;
}

export function UsersAdmin({ users, selfId }: { users: ToolUserView[]; selfId: string | null }) {
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const current = users.find(user => user.id === editing);
  return <section className="card">
    <div className="actions" style={{ justifyContent: 'space-between' }}>
      <h2>Người dùng</h2>
      <button type="button" className="primary" onClick={() => setEditing('new')}>Thêm người dùng</button>
    </div>
    {editing && <UserForm key={editing} user={current} self={current?.id === selfId} onDone={() => setEditing(null)} />}
    {users.length ? <div className="tw"><table className="users-table">
      <thead><tr><th scope="col">Tài khoản</th><th scope="col">Công cụ</th><th scope="col">Lượt đã dùng</th><th scope="col">Tài khoản B</th><th scope="col" /></tr></thead>
      <tbody>{users.map(user => <tr key={user.id}>
        <td>
          <strong>{user.displayName}</strong>
          <div className="muted">{user.username} · {ROLE_LABELS[user.role]}</div>
          {user.disabled && <Badge s="FAILED" text="Đang khoá" />}
          <div className="muted">Đăng nhập: {user.lastLoginAt ? fmtTime(user.lastLoginAt) : 'chưa'}</div>
        </td>
        <td>{user.role === 'ADMIN' ? <span className="muted">Toàn quyền</span>
          : user.tools.length ? user.tools.map(tool => <div key={tool}>{CUSTOMER_TOOL_LABELS[tool]}</div>) : <span className="muted">Chưa cấp</span>}</td>
        <td>{user.role === 'ADMIN' ? <span className="muted">Không tính lượt</span> : user.usage
          .filter(row => user.tools.includes(TOOL_METERS[row.meter].tool))
          .map(row => <div key={row.meter} className={row.limit !== null && row.used >= row.limit ? 'err' : undefined}>
            {row.label}: {usageText(row)}</div>)}</td>
        <td>{user.targets.length ? user.targets.map(target => target.code).join(', ') : <span className="muted">Chưa giao</span>}</td>
        <td><div className="actions">
          <button type="button" className="sm" onClick={() => setEditing(user.id)}>Sửa</button>
          {user.id !== selfId && <DeleteUser user={user} />}
        </div></td>
      </tr>)}</tbody>
    </table></div> : <Empty>Chưa có người dùng. Thêm tài khoản quản trị đầu tiên để không phải dùng mã truy cập.</Empty>}
  </section>;
}

function DeleteUser({ user }: { user: ToolUserView }) {
  const submit = useSubmit();
  return <>
    <button type="button" className="sm danger" disabled={submit.pending} onClick={() => {
      if (confirm(`Xoá người dùng ${user.username}? Tài khoản B của họ sẽ trở về chưa giao; lịch sử đăng bài vẫn được giữ.`)) {
        submit.run(() => bff('DELETE', `tool-users/${user.id}`), 'Đã xoá');
      }
    }}>Xoá</button>
    {submit.error && <span className="err" role="alert">{submit.error}</span>}
  </>;
}

function UserForm({ user, self, onDone }: { user?: ToolUserView; self: boolean; onDone: () => void }) {
  const submit = useSubmit();
  const [role, setRole] = useState<'ADMIN' | 'USER'>(user?.role ?? 'USER');
  const [tools, setTools] = useState<CustomerTool[]>(user?.tools ?? [...CUSTOMER_TOOLS]);
  const [quotas, setQuotas] = useState<Record<ToolMeter, { period: QuotaPeriod; limit: string }>>(() => Object.fromEntries(TOOL_METER_KEYS.map(meter => {
    const row = user?.usage.find(item => item.meter === meter);
    return [meter, { period: row?.period ?? 'DAY', limit: row?.limit === null || row?.limit === undefined ? '' : String(row.limit) }];
  })) as Record<ToolMeter, { period: QuotaPeriod; limit: string }>);

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const password = String(values.get('password') ?? '');
    const body = {
      displayName: String(values.get('displayName') ?? ''),
      role, tools, disabled: values.get('disabled') === 'on',
      quotas: TOOL_METER_KEYS.filter(meter => quotas[meter].limit.trim() !== '')
        .map(meter => ({ meter, period: quotas[meter].period, limit: Number(quotas[meter].limit) })),
      ...(password && { password }),
    };
    submit.run(async () => {
      const res = user ? await bff('PUT', `tool-users/${user.id}`, body)
        : await bff('POST', 'tool-users', { ...body, username: values.get('username') });
      if (res.ok) onDone();
      return res;
    }, user ? 'Đã lưu người dùng' : 'Đã tạo người dùng');
  }

  return <form className="card" onSubmit={save} style={{ background: 'var(--panel-2)' }}>
    <h3>{user ? `Sửa ${user.username}` : 'Người dùng mới'}</h3>
    <div className="row">
      <label className="field">Tên đăng nhập
        <input name="username" defaultValue={user?.username} disabled={!!user} required={!user} autoComplete="off"
          pattern="[a-zA-Z0-9._\-]{3,40}" title="3–40 ký tự: chữ không dấu, số, dấu chấm, gạch dưới hoặc gạch ngang" /></label>
      <label className="field">Tên hiển thị<input name="displayName" defaultValue={user?.displayName} required maxLength={120} /></label>
      <label className="field">{user ? 'Đặt lại mật khẩu (để trống nếu giữ nguyên)' : 'Mật khẩu'}
        <input name="password" type="password" autoComplete="new-password" minLength={8} required={!user} /></label>
    </div>
    <div className="row">
      <label className="field">Vai trò
        <select value={role} onChange={e => setRole(e.target.value as 'ADMIN' | 'USER')} disabled={self}>
          <option value="USER">Người dùng — chỉ dùng công cụ được cấp</option>
          <option value="ADMIN">Quản trị — toàn quyền, quản lý tài khoản B và người dùng</option>
        </select></label>
      <label className="field"><span><input type="checkbox" name="disabled" defaultChecked={user?.disabled} disabled={self} /> Khoá tài khoản</span></label>
    </div>
    {role === 'USER' && <>
      <fieldset className="field"><legend>Công cụ được dùng</legend>
        <div className="choice-row">{CUSTOMER_TOOLS.map(tool => <label key={tool}>
          <input type="checkbox" checked={tools.includes(tool)}
            onChange={e => setTools(e.target.checked ? [...tools, tool] : tools.filter(item => item !== tool))} /> {CUSTOMER_TOOL_LABELS[tool]}
        </label>)}</div>
      </fieldset>
      <fieldset className="field"><legend>Hạn mức lượt dùng (để trống = không giới hạn, 0 = không cho dùng)</legend>
        {TOOL_METER_KEYS.filter(meter => tools.includes(TOOL_METERS[meter].tool)).map(meter => <div className="row" key={meter}>
          <span className="field" style={{ flexBasis: 240 }}>{TOOL_METERS[meter].label}</span>
          <label className="field">Số {TOOL_METERS[meter].unit}
            <input type="number" min={0} value={quotas[meter].limit} placeholder="Không giới hạn"
              onChange={e => setQuotas({ ...quotas, [meter]: { ...quotas[meter], limit: e.target.value } })} /></label>
          <label className="field">Chu kỳ
            <select value={quotas[meter].period} onChange={e => setQuotas({ ...quotas, [meter]: { ...quotas[meter], period: e.target.value as QuotaPeriod } })}>
              {QUOTA_PERIODS.map(period => <option key={period} value={period}>{QUOTA_PERIOD_LABELS[period]}</option>)}
            </select></label>
        </div>)}
        {!tools.length && <p className="muted">Chọn ít nhất một công cụ để cấu hình lượt dùng.</p>}
      </fieldset>
    </>}
    <div className="actions">
      <button className="primary" disabled={submit.pending}>{submit.pending ? 'Đang lưu…' : 'Lưu'}</button>
      <button type="button" onClick={onDone}>Đóng</button>
    </div>
    {submit.error && <p className="err" role="alert">{submit.error}</p>}
  </form>;
}

export function TargetOwners({ targets, users }: { targets: OwnedTarget[]; users: ToolUserView[] }) {
  const submit = useSubmit();
  const owners = users.filter(user => user.role === 'USER');
  return <section className="card">
    <h2>Giao tài khoản B cho người dùng</h2>
    <p className="muted">Người dùng chỉ thấy và chỉ đăng bằng các tài khoản B được giao. Đăng nhập Facebook cho tài khoản B ở mục Quản trị luồng → Hồ sơ B.</p>
    {targets.length ? <div className="tw"><table>
      <thead><tr><th scope="col">Tài khoản B</th><th scope="col">Chủ sở hữu</th></tr></thead>
      <tbody>{targets.map(target => <tr key={target.id}>
        <td><strong>{target.code}</strong> · {target.name} {!target.enabled && <Badge s="FAILED" text="Đang tắt" />}</td>
        <td><select aria-label={`Chủ sở hữu ${target.code}`} value={target.ownerId ?? ''} disabled={submit.pending}
          onChange={e => submit.run(() => bff('PUT', `tool-users/targets/${target.id}/owner`, { userId: e.target.value || null }), 'Đã đổi chủ sở hữu')}>
          <option value="">— Chưa giao (chỉ quản trị dùng) —</option>
          {owners.map(user => <option key={user.id} value={user.id}>{user.displayName} ({user.username})</option>)}
        </select></td>
      </tr>)}</tbody>
    </table></div> : <Empty>Chưa có tài khoản B.</Empty>}
    {submit.error && <p className="err" role="alert">{submit.error}</p>}
    {submit.done && <p role="status">{submit.done}</p>}
  </section>;
}

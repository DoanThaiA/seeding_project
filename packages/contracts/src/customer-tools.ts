import { z } from 'zod';

export const CUSTOMER_TOOLS = ['group-posts', 'comment-scripts'] as const;
export type CustomerTool = (typeof CUSTOMER_TOOLS)[number];
export const ALL_CUSTOMER_TOOLS = 'customer-tools';
export type CustomerToolAccess = CustomerTool | typeof ALL_CUSTOMER_TOOLS;

export const CUSTOMER_TOOL_LABELS: Record<CustomerTool, string> = {
  'group-posts': 'Đăng bài vào group',
  'comment-scripts': 'Bình luận vào bài viết',
};

export function customerCanUseTool(access: CustomerToolAccess, tool: CustomerTool) {
  return access === ALL_CUSTOMER_TOOLS || access === tool;
}

/** The tools an access code or user may open, in menu order. */
export function customerTools(access: CustomerToolAccess | readonly CustomerTool[]): CustomerTool[] {
  if (Array.isArray(access)) return CUSTOMER_TOOLS.filter(tool => access.includes(tool));
  return CUSTOMER_TOOLS.filter(tool => customerCanUseTool(access as CustomerToolAccess, tool));
}

/**
 * Usage meters with an optional per-user limit. Each meter belongs to one tool.
 * group-posts: one post into one group. comment-scripts: one script run. comment-ai: one AI-written script.
 */
export const TOOL_METERS = {
  'group-posts': { tool: 'group-posts', label: 'Bài đăng vào group', unit: 'bài' },
  'comment-scripts': { tool: 'comment-scripts', label: 'Lượt chạy kịch bản bình luận', unit: 'lượt chạy' },
  'comment-ai': { tool: 'comment-scripts', label: 'Lượt tạo kịch bản bằng AI', unit: 'lượt tạo' },
  'hot-posts': { tool: 'comment-scripts', label: 'Bài viết hot tìm được', unit: 'bài' },
} as const satisfies Record<string, { tool: CustomerTool; label: string; unit: string }>;
export type ToolMeter = keyof typeof TOOL_METERS;
export const TOOL_METER_KEYS = Object.keys(TOOL_METERS) as ToolMeter[];

export const QUOTA_PERIODS = ['DAY', 'MONTH', 'TOTAL'] as const;
export type QuotaPeriod = (typeof QUOTA_PERIODS)[number];
export const QUOTA_PERIOD_LABELS: Record<QuotaPeriod, string> = { DAY: 'mỗi ngày', MONTH: 'mỗi tháng', TOTAL: 'tổng cộng' };

export const TOOL_USER_ROLES = ['ADMIN', 'USER'] as const;
export type ToolUserRole = (typeof TOOL_USER_ROLES)[number];

export const USERNAME = z.string().trim().toLowerCase()
  .regex(/^[a-z0-9._-]{3,40}$/, 'Tên đăng nhập gồm 3–40 ký tự: chữ thường không dấu, số, dấu chấm, gạch dưới hoặc gạch ngang.');
export const PASSWORD = z.string().min(8, 'Mật khẩu cần ít nhất 8 ký tự.').max(200);

export const LoginInput = z.object({ username: z.string().trim().toLowerCase().min(1).max(40), password: z.string().min(1).max(200) });

const QuotaInput = z.object({ meter: z.enum(TOOL_METER_KEYS as [ToolMeter, ...ToolMeter[]]), period: z.enum(QUOTA_PERIODS),
  limit: z.number().int().min(0).max(1_000_000) });
export type QuotaInput = z.infer<typeof QuotaInput>;

const userFields = {
  displayName: z.string().trim().min(1, 'Nhập tên hiển thị.').max(120),
  role: z.enum(TOOL_USER_ROLES),
  tools: z.array(z.enum(CUSTOMER_TOOLS)).max(CUSTOMER_TOOLS.length),
  disabled: z.boolean(),
  quotas: z.array(QuotaInput).max(TOOL_METER_KEYS.length),
};
export const ToolUserCreate = z.object({ username: USERNAME, password: PASSWORD, ...userFields,
  disabled: userFields.disabled.default(false), quotas: userFields.quotas.default([]) });
export const ToolUserUpdate = z.object({ ...userFields, password: PASSWORD.optional() }).partial();

export interface QuotaUsage {
  meter: ToolMeter;
  label: string;
  unit: string;
  period: QuotaPeriod | null;
  limit: number | null;
  used: number;
}

export interface ToolUserView {
  id: string;
  username: string;
  displayName: string;
  role: ToolUserRole;
  tools: CustomerTool[];
  disabled: boolean;
  createdAt: string;
  lastLoginAt: string | null;
  targets: { id: string; code: string; name: string }[];
  usage: QuotaUsage[];
}

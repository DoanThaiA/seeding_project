export const CUSTOMER_TOOLS = ['group-posts', 'comment-scripts'] as const;
export type CustomerTool = (typeof CUSTOMER_TOOLS)[number];
export const ALL_CUSTOMER_TOOLS = 'customer-tools';
export type CustomerToolAccess = CustomerTool | typeof ALL_CUSTOMER_TOOLS;

export function customerCanUseTool(access: CustomerToolAccess, tool: CustomerTool) {
  return access === ALL_CUSTOMER_TOOLS || access === tool;
}

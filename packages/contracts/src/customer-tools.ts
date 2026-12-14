export const CUSTOMER_TOOLS = ['group-posts', 'comment-scripts'] as const;
export type CustomerTool = (typeof CUSTOMER_TOOLS)[number];

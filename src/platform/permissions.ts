/** The permission catalog. Grants are a la carte per user; presets only tick a starting set. */
export const PERMISSIONS = {
  'time.logOwn': { area: 'Time', label: 'Log own time' },
  'time.editOwn': { area: 'Time', label: 'Edit own time' },
  'time.viewAll': { area: 'Time', label: 'View all time', scoped: true },
  'time.editOthers': { area: 'Time', label: "Edit others' time", scoped: true },
  'time.approve': { area: 'Time', label: 'Approve time', scoped: true, human: true },
  'projects.view': { area: 'Projects', label: 'View projects', scoped: true },
  'projects.manage': { area: 'Projects', label: 'Manage projects and tasks', scoped: true },
  'projects.manageTeam': { area: 'Projects', label: 'Manage project team', scoped: true },
  'contracts.view': { area: 'Contracts', label: 'View contracts' },
  'contracts.manage': { area: 'Contracts', label: 'Manage contracts and lines' },
  'money.viewRevenue': { area: 'Money', label: 'View revenue' },
  'money.viewCost': { area: 'Money', label: 'View cost and margin' },
  'money.viewCostRates': { area: 'Money', label: 'View cost rates' },
  'money.manageCostRates': { area: 'Money', label: 'Manage cost rates', human: true },
  'money.manageExpenses': { area: 'Money', label: 'Manage expenses', scoped: true },
  'close.viewReports': { area: 'Close', label: 'View financial reports' },
  'close.closePeriods': { area: 'Close', label: 'Close periods', human: true },
  'close.reopenPeriods': { area: 'Close', label: 'Reopen periods', human: true },
  'close.export': { area: 'Close', label: 'Export financial data' },
  'bank.view': { area: 'Bank', label: 'View bank transactions' },
  'bank.match': { area: 'Bank', label: 'Match bank transactions' },
  'board.view': { area: 'Board', label: 'View board' },
  'board.editCards': { area: 'Board', label: 'Edit cards' },
  'board.configure': { area: 'Board', label: 'Configure boards and rules' },
  'integrations.manageBasecamp': { area: 'Integrations', label: 'Manage the Basecamp connection' },
  'integrations.linkProjects': { area: 'Integrations', label: 'Link projects to Basecamp' },
  'integrations.manageMercury': { area: 'Integrations', label: 'Sync the Mercury bank feed' },
  'integrations.manageWebhooks': { area: 'Integrations', label: 'Manage outbound webhooks' },
  'crm.view': { area: 'CRM', label: 'View accounts, contacts and CRM records' },
  'crm.viewAll': { area: 'CRM', label: "See everyone's deals, activities and quotes" },
  'crm.editOthers': { area: 'CRM', label: "Change other people's deals, activities and quotes" },
  'crm.manage': { area: 'CRM', label: 'Manage accounts, contacts and activities' },
  'crm.manageDeals': { area: 'CRM', label: 'Manage deals and quotes' },
  'crm.configure': { area: 'CRM', label: 'Configure pipelines, stages and the service catalog' },
  'crm.import': { area: 'CRM', label: 'Import CRM data', human: true },
  'crm.export': { area: 'CRM', label: 'Export CRM lists' },
  'crm.merge': { area: 'CRM', label: 'Merge duplicate records', human: true },
  'crm.connectMailbox': { area: 'CRM', label: 'Connect own mailbox and calendar' },
  'agent.connect': { area: 'Agent', label: 'Connect an AI agent through the MCP' },
  'admin.manageSettings': { area: 'Admin', label: 'Manage settings and picklists' },
  'admin.manageUsers': { area: 'Admin', label: 'Manage users and permissions', human: true },
  'admin.viewAudit': { area: 'Admin', label: 'View audit log' },
  'admin.manageApiKeys': { area: 'Admin', label: 'Manage API keys', human: true },
} as const satisfies Record<string, { area: string; label: string; scoped?: boolean; human?: boolean }>;

export type PermissionKey = keyof typeof PERMISSIONS;
export type Scope = 'All' | 'Assigned';
export const ALL_PERMISSIONS = Object.keys(PERMISSIONS) as PermissionKey[];
export const isPermission = (k: string): k is PermissionKey => k in PERMISSIONS;

const pick = (...prefixes: string[]) =>
  ALL_PERMISSIONS.filter((k) => prefixes.some((p) => k === p || (p.endsWith('.') && k.startsWith(p))));

export const PRESETS: Record<string, { permissions: PermissionKey[]; scope: Scope }> = {
  Owner: { permissions: ALL_PERMISSIONS, scope: 'All' },
  'Delivery lead': {
    scope: 'All',
    permissions: pick('time.', 'projects.', 'contracts.view', 'money.viewRevenue', 'money.manageExpenses', 'board.', 'integrations.linkProjects', 'agent.connect', 'crm.view'),
  },
  Contributor: {
    scope: 'Assigned',
    permissions: pick('time.logOwn', 'time.editOwn', 'projects.view', 'board.view', 'board.editCards', 'agent.connect', 'crm.view'),
  },
  Bookkeeper: {
    scope: 'All',
    permissions: pick('time.viewAll', 'time.approve', 'projects.view', 'contracts.view', 'money.', 'close.', 'bank.', 'integrations.manageMercury', 'admin.viewAudit', 'crm.view'),
  },
  Sales: {
    scope: 'All',
    permissions: pick('crm.view', 'crm.viewAll', 'crm.manage', 'crm.manageDeals', 'crm.export', 'crm.connectMailbox', 'contracts.view', 'money.viewRevenue', 'agent.connect'),
  },
};

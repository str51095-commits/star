import type { ColumnType, Generated } from 'kysely';

/** 数据库里由默认值生成、写入时可以不填的时间字段 */
type CreatedAt = ColumnType<Date, Date | undefined, Date>;
type UpdatedAt = ColumnType<Date, Date | undefined, Date>;
/** 由数据库计算出来、程序不能写的字段 */
type ReadOnly<T> = ColumnType<T, never, never>;

export type UserStatus = 'pending' | 'active' | 'disabled' | 'rejected';
export type Role = 'gm' | 'buyer' | 'finance' | 'warehouse' | 'admin' | 'pm';
export type PushMode = 'none' | 'owner' | 'friend';

export interface UsersTable {
  id: Generated<number>;
  name: string;
  phone: string;
  password_hash: string;
  status: UserStatus;
  push_mode: ColumnType<PushMode, PushMode | undefined, PushMode>;
  pushplus_to_token: string | null;
  invite_id: number | null;
  failed_login_count: ColumnType<number, number | undefined, number>;
  locked_until: Date | null;
  must_change_password: ColumnType<number, number | undefined, number>;
  password_changed_at: Date | null;
  approved_by: number | null;
  approved_at: Date | null;
  rejected_by: number | null;
  rejected_at: Date | null;
  reject_reason: string | null;
  disabled_by: number | null;
  disabled_at: Date | null;
  disable_reason: string | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface UserRolesTable {
  id: Generated<number>;
  user_id: number;
  role: Role;
  granted_by: number | null;
  granted_at: CreatedAt;
  revoked_by: number | null;
  revoked_at: Date | null;
  active_flag: ReadOnly<number | null>;
}

export interface InviteCodesTable {
  id: Generated<number>;
  code: string;
  created_by: number;
  created_at: CreatedAt;
  expires_at: Date;
  revoked_by: number | null;
  revoked_at: Date | null;
}

export interface SessionsTable {
  id: Generated<number>;
  user_id: number;
  token_hash: string;
  user_agent: string | null;
  ip: string | null;
  created_at: CreatedAt;
  last_active_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
  revoke_reason: string | null;
}

export interface OperationLogsTable {
  id: Generated<number>;
  target_type: string;
  target_id: string;
  action: string;
  operator_id: number | null;
  from_status: string | null;
  to_status: string | null;
  detail: ColumnType<unknown, string | null, never>;
  ip: string | null;
  created_at: CreatedAt;
}

export interface SettingsTable {
  k: string;
  v: string;
  updated_by: number | null;
  updated_at: UpdatedAt;
}

export interface SystemAlertsTable {
  id: Generated<number>;
  type: string;
  dedupe_key: string;
  title: string;
  detail: string | null;
  created_at: CreatedAt;
  last_seen_at: Date;
  resolved_at: Date | null;
  resolved_by: number | null;
  active_flag: ReadOnly<number | null>;
}

export type BackupStatus = 'uploaded' | 'failed' | 'local_only';

export interface BackupRunsTable {
  id: Generated<number>;
  file_name: string;
  file_size: number;
  file_time: Date;
  status: BackupStatus;
  cos_key: string | null;
  error: string | null;
  attempts: ColumnType<number, number | undefined, number>;
  uploaded_at: Date | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

/** 定点小数：读出来是字符串，不经过浮点数 */
type Decimal = string;
export type MaterialStatus = 'active' | 'merged';
export type SupplierStatus = 'new' | 'normal' | 'paused' | 'blacklisted';
export type QualificationType = 'license' | 'cert';
export type ImportType = 'suppliers' | 'materials' | 'prices';

export interface MaterialsTable {
  id: Generated<number>;
  name: string;
  spec: string;
  name_key: string;
  spec_key: string;
  category: string;
  price_unit: string;
  stock_unit: string;
  units_per_stock: Decimal;
  name_py: string;
  search_text: string;
  low_stock: Decimal | null;
  status: ColumnType<MaterialStatus, MaterialStatus | undefined, MaterialStatus>;
  merged_into: number | null;
  merged_by: number | null;
  merged_at: Date | null;
  qr_code: string | null;
  track_warranty: ColumnType<number, number | undefined, number>;
  created_by: number | null;
  updated_by: number | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface MaterialAliasesTable {
  id: Generated<number>;
  material_id: number;
  alias: string;
  alias_key: string;
  created_by: number | null;
  created_at: CreatedAt;
  removed_by: number | null;
  removed_at: Date | null;
  active_flag: ReadOnly<number | null>;
}

export interface SuppliersTable {
  id: Generated<number>;
  name: string;
  name_key: string;
  credit_code: string | null;
  contact: string | null;
  phone: string | null;
  address: string | null;
  main_products: string | null;
  invoice_info: string | null;
  search_text: string;
  status: ColumnType<SupplierStatus, SupplierStatus | undefined, SupplierStatus>;
  status_reason: string | null;
  status_by: number | null;
  status_at: Date | null;
  approved_at: Date | null;
  created_by: number | null;
  updated_by: number | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface SupplierQualificationsTable {
  id: Generated<number>;
  supplier_id: number;
  type: QualificationType;
  name: string;
  expires_on: string | null;
  created_by: number;
  created_at: CreatedAt;
  voided_by: number | null;
  voided_at: Date | null;
}

export interface AttachmentsTable {
  id: Generated<number>;
  owner_type: string;
  owner_id: number;
  storage_key: string;
  file_name: string;
  mime: string;
  size: number;
  sha256: string;
  uploaded_by: number;
  created_at: CreatedAt;
  voided_by: number | null;
  voided_at: Date | null;
}

export interface ImportBatchesTable {
  id: Generated<number>;
  type: ImportType;
  file_name: string;
  total_rows: number;
  success_rows: number;
  skipped_rows: number;
  failed_rows: number;
  errors: ColumnType<Array<{ row: number; message: string }> | null, string | null, never>;
  imported_by: number;
  created_at: CreatedAt;
  voided_by: number | null;
  voided_at: Date | null;
}

export interface ImportedPricesTable {
  id: Generated<number>;
  batch_id: number;
  material_id: number;
  original_material_id: number | null;
  supplier_id: number;
  project_name: string | null;
  purchased_on: string;
  unit_price: Decimal;
  quantity: Decimal | null;
  created_at: CreatedAt;
  voided_by: number | null;
  voided_at: Date | null;
}

export type ProjectStatus = 'active' | 'ended';
export type DeliveryType = 'warehouse' | 'site';
export type OrderStatus =
  | 'draft'
  | 'to_fill'
  | 'pending'
  | 'rejected'
  | 'to_pay'
  | 'revising'
  | 'to_receive'
  | 'partial'
  | 'to_invoice'
  | 'done'
  | 'voided';

export interface ProjectsTable {
  id: Generated<number>;
  name: string;
  name_key: string;
  code: string | null;
  status: ColumnType<ProjectStatus, ProjectStatus | undefined, ProjectStatus>;
  is_stock: ColumnType<number, number | undefined, never>;
  budget: number | null;
  capacity_kw: Decimal | null;
  manager_id: number | null;
  created_by: number | null;
  ended_by: number | null;
  ended_at: Date | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface ProjectListsTable {
  id: Generated<number>;
  project_id: number;
  version: number;
  client_key: string;
  created_by: number;
  created_at: CreatedAt;
  replaced_by: number | null;
  replaced_at: Date | null;
  active_project_id: ColumnType<number | null, never, never>;
}
export interface ProjectListItemsTable {
  id: Generated<number>;
  list_id: number;
  seq: number;
  group_name: string;
  material_id: number;
  name: string;
  spec: string;
  stock_unit: string;
  quantity: Decimal;
}

export interface DocSequencesTable {
  prefix: string;
  day: string;
  last_no: number;
}

/** 填单页的内容，存在采购单的 draft 里。没填完也能存。 */
export interface OrderContent {
  projectId: number | null;
  supplierId: number | null;
  items: Array<{
    materialId: number;
    unitPrice: string;
    quantity: string;
    /** 填的时候看到的单位和换算，提交时核对有没有被别人改过 */
    unitKey: string;
  }>;
  freight: string;
  discount: string;
  expectedOn: string | null;
  deliveryType: DeliveryType;
  address: string;
  receiver: string;
  remark: string;
  urgent: boolean;
  urgentReason: string;
}

export interface PurchaseOrdersTable {
  id: Generated<number>;
  order_no: string | null;
  client_key: string;
  status: ColumnType<OrderStatus, OrderStatus | undefined, OrderStatus>;
  draft: ColumnType<OrderContent | null, string | null, string | null>;
  rev: ColumnType<number, number | undefined, number>;
  version: ColumnType<number, number | undefined, number>;
  project_id: number | null;
  supplier_id: number | null;
  summary: ColumnType<string, string | undefined, string>;
  freight: ColumnType<number, number | undefined, number>;
  discount: ColumnType<number, number | undefined, number>;
  total: ColumnType<number, number | undefined, number>;
  urgent: ColumnType<number, number | undefined, number>;
  urgent_reason: string | null;
  expected_on: string | null;
  delivery_type: ColumnType<DeliveryType, DeliveryType | undefined, DeliveryType>;
  address: string | null;
  receiver: string | null;
  remark: string | null;
  created_by: number;
  submitted_by: number | null;
  submitted_at: Date | null;
  approved_by: number | null;
  approved_at: Date | null;
  approved_amount: number | null;
  reject_reason: string | null;
  voided_by: number | null;
  voided_at: Date | null;
  void_reason: string | null;
  deleted_at: Date | null;
  source: ColumnType<string, string | undefined, string>;
  invoice_done_by: number | null;
  invoice_done_at: Date | null;
  done_at: Date | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface PurchaseOrderItemsTable {
  id: Generated<number>;
  order_id: number;
  version: number;
  line_no: number;
  material_id: number;
  original_material_id: number | null;
  name: string;
  spec: string;
  price_unit: string;
  stock_unit: string;
  units_per_stock: Decimal;
  quantity: Decimal;
  price_quantity: Decimal;
  unit_price: Decimal;
  amount: number;
  last_price: Decimal | null;
  last_date: string | null;
  last_supplier: string | null;
  received: ColumnType<Decimal, Decimal | undefined, Decimal>;
  accepted: ColumnType<Decimal, Decimal | undefined, Decimal>;
  settled: ColumnType<Decimal, Decimal | undefined, Decimal>;
  created_at: CreatedAt;
}

export interface OrderApprovalsTable {
  id: Generated<number>;
  order_id: number;
  version: number;
  action: 'approve' | 'reject';
  approver_id: number;
  reason: string | null;
  is_batch: number;
  snapshot: ColumnType<unknown, string, never>;
  on_behalf_of: number | null;
  created_at: CreatedAt;
}

export interface UserPrefsTable {
  user_id: number;
  project_id: number | null;
  delivery_type: DeliveryType;
  address: string | null;
  receiver: string | null;
  updated_at: UpdatedAt;
}

export type NotifyEvent = 'pending' | 'remind' | 'to_fill' | 'to_pay' | 'approved' | 'rejected' | 'overdue' | 'invoice' | 'test';
export type NotifyStatus = 'queued' | 'sending' | 'sent' | 'delivered' | 'unconfirmed' | 'failed' | 'skipped';

export interface NotifyMessagesTable {
  id: Generated<number>;
  event: NotifyEvent;
  user_id: number;
  order_id: number | null;
  order_version: number | null;
  expense_id: number | null;
  expense_version: number | null;
  title: string;
  content: string;
  content_hash: string;
  urgent: ColumnType<number, number | undefined, number>;
  dedupe_key: string | null;
  status: ColumnType<NotifyStatus, NotifyStatus | undefined, NotifyStatus>;
  attempts: ColumnType<number, number | undefined, number>;
  next_at: ColumnType<Date, Date | undefined, Date>;
  sent_at: Date | null;
  finished_at: Date | null;
  error: string | null;
  created_by: number | null;
  created_at: CreatedAt;
  updated_at: UpdatedAt;
}

export interface NotifyAttemptsTable {
  id: Generated<number>;
  message_id: number;
  attempt_no: number;
  callback_key: string;
  sent_at: Date;
  code: string | null;
  short_code: string | null;
  result: 'delivered' | 'failed' | null;
  error: string | null;
  finished_at: Date | null;
}

export interface SupplierBankAccountsTable {
  id: Generated<number>;
  supplier_id: number;
  holder: string;
  bank: string;
  account_enc: string;
  account_tail: string;
  created_by: number;
  created_at: CreatedAt;
  voided_by: number | null;
  voided_at: Date | null;
  void_reason: string | null;
}

export interface PaymentsTable {
  id: Generated<number>;
  order_id: number;
  order_version: number;
  amount: number;
  account_id: number;
  paid_on: string;
  created_by: number;
  created_at: CreatedAt;
  voided_by: number | null;
  voided_at: Date | null;
  void_reason: string | null;
  active_order_id: ColumnType<number | null, never, never>;
}

export interface DeliveriesTable {
  id: Generated<number>;
  order_id: number;
  batch_no: number;
  client_key: string;
  delivered_on: string;
  expected_on: string | null;
  delivery_type: DeliveryType;
  remark: string | null;
  created_by: number;
  created_at: CreatedAt;
  voided_by: number | null;
  voided_at: Date | null;
  void_reason: string | null;
}

export interface DeliveryItemsTable {
  id: Generated<number>;
  delivery_id: number;
  order_item_id: number;
  received: Decimal;
  accepted: Decimal;
  reason: string | null;
}

export type ExceptionMethod = 'resend' | 'exchange' | 'refund';
export interface OrderExceptionsTable {
  id: Generated<number>;
  order_id: number;
  order_item_id: number;
  type: 'rejected' | 'short';
  quantity: Decimal;
  note: string | null;
  delivery_id: number | null;
  method: ExceptionMethod | null;
  method_by: number | null;
  method_at: Date | null;
  refund_id: number | null;
  closed_at: Date | null;
  created_by: number;
  created_at: CreatedAt;
  voided_at: Date | null;
}

export interface RefundsTable {
  id: Generated<number>;
  order_id: number;
  amount: number;
  refunded_on: string;
  created_by: number;
  created_at: CreatedAt;
  voided_by: number | null;
  voided_at: Date | null;
  void_reason: string | null;
}

export interface SupplierRatingsTable {
  id: Generated<number>;
  order_id: number;
  supplier_id: number;
  stars: number;
  comment: string | null;
  created_by: number;
  created_at: CreatedAt;
}

export interface WarehousesTable {
  id: Generated<number>;
  name: string;
  created_at: CreatedAt;
}

export interface StockTable {
  material_id: number;
  warehouse_id: number;
  quantity: Decimal;
  updated_at: UpdatedAt;
}

export type StockDocType = 'purchase_in' | 'direct_in' | 'direct_out' | 'merge' | 'issue_out' | 'return_in' | 'stocktake';
export interface StockDocsTable {
  id: Generated<number>;
  doc_no: string;
  type: StockDocType;
  warehouse_id: number;
  project_id: number | null;
  delivery_id: number | null;
  request_id: number | null;
  stocktake_id: number | null;
  reversal_of: number | null;
  created_by: number;
  created_at: CreatedAt;
}

export interface StockDocItemsTable {
  id: Generated<number>;
  doc_id: number;
  material_id: number;
  quantity: Decimal;
  stock_unit: string;
  order_item_id: number | null;
  unit_cost: Decimal | null;
}

export interface StockLedgerTable {
  id: Generated<number>;
  material_id: number;
  warehouse_id: number;
  doc_id: number;
  change_qty: Decimal;
  balance: Decimal;
  created_at: CreatedAt;
}

export type StockRequestType = 'issue' | 'return';
export type StockRequestStatus = 'pending' | 'done' | 'rejected' | 'cancelled';
export type ExpenseType = 'advance' | 'reimburse' | 'entertain';
export type ExpenseStatus = 'pending' | 'rejected' | 'to_pay' | 'to_settle' | 'settling' | 'to_balance' | 'done' | 'voided';

export interface ExpensesTable {
  id: Generated<number>;
  doc_no: string;
  client_key: string;
  type: ExpenseType;
  status: ColumnType<ExpenseStatus, ExpenseStatus | undefined, ExpenseStatus>;
  version: ColumnType<number, number | undefined, number>;
  project_id: number | null;
  reason: string;
  occurred_on: string | null;
  /** 分 */
  amount: number;
  actual_amount: number | null;
  settle_note: string | null;
  created_by: number;
  created_at: CreatedAt;
  submitted_at: ColumnType<Date, Date | undefined, Date>;
  approved_by: number | null;
  approved_at: Date | null;
  settle_approved_by: number | null;
  settle_approved_at: Date | null;
  reject_reason: string | null;
  voided_by: number | null;
  voided_at: Date | null;
  void_reason: string | null;
}

export type ExpensePaymentKind = 'pay' | 'topup' | 'refund';
export interface ExpensePaymentsTable {
  id: Generated<number>;
  expense_id: number;
  kind: ExpensePaymentKind;
  amount: number;
  paid_on: string;
  created_by: number;
  created_at: CreatedAt;
  voided_by: number | null;
  voided_at: Date | null;
  void_reason: string | null;
}

export interface StockRequestsTable {
  id: Generated<number>;
  doc_no: string;
  client_key: string;
  type: StockRequestType;
  status: ColumnType<StockRequestStatus, StockRequestStatus | undefined, StockRequestStatus>;
  warehouse_id: number;
  project_id: number;
  remark: string | null;
  created_by: number;
  created_at: CreatedAt;
  handled_by: number | null;
  handled_at: Date | null;
  reject_reason: string | null;
}

export interface StockRequestItemsTable {
  id: Generated<number>;
  request_id: number;
  material_id: number;
  name: string;
  spec: string;
  stock_unit: string;
  quantity: Decimal;
}

export type StocktakeStatus = 'counting' | 'review' | 'done' | 'voided';
export interface StocktakesTable {
  id: Generated<number>;
  doc_no: string;
  status: ColumnType<StocktakeStatus, StocktakeStatus | undefined, StocktakeStatus>;
  version: ColumnType<number, number | undefined, number>;
  warehouse_id: number;
  created_by: number;
  created_at: CreatedAt;
  submitted_by: number | null;
  submitted_at: Date | null;
  reviewed_by: number | null;
  reviewed_at: Date | null;
  return_reason: string | null;
  voided_by: number | null;
  voided_at: Date | null;
  void_reason: string | null;
}

export interface StocktakeItemsTable {
  id: Generated<number>;
  stocktake_id: number;
  material_id: number;
  name: string;
  spec: string;
  stock_unit: string;
  book_qty: Decimal;
  actual_qty: Decimal | null;
  reason: string | null;
  counted_by: number;
  counted_at: Date;
}

export interface Database {
  stock_requests: StockRequestsTable;
  expenses: ExpensesTable;
  expense_payments: ExpensePaymentsTable;
  stock_request_items: StockRequestItemsTable;
  stocktakes: StocktakesTable;
  stocktake_items: StocktakeItemsTable;
  deliveries: DeliveriesTable;
  delivery_items: DeliveryItemsTable;
  order_exceptions: OrderExceptionsTable;
  refunds: RefundsTable;
  supplier_ratings: SupplierRatingsTable;
  warehouses: WarehousesTable;
  stock: StockTable;
  stock_docs: StockDocsTable;
  stock_doc_items: StockDocItemsTable;
  stock_ledger: StockLedgerTable;
  supplier_bank_accounts: SupplierBankAccountsTable;
  payments: PaymentsTable;
  notify_messages: NotifyMessagesTable;
  notify_attempts: NotifyAttemptsTable;
  projects: ProjectsTable;
  project_lists: ProjectListsTable;
  project_list_items: ProjectListItemsTable;
  doc_sequences: DocSequencesTable;
  purchase_orders: PurchaseOrdersTable;
  purchase_order_items: PurchaseOrderItemsTable;
  order_approvals: OrderApprovalsTable;
  user_prefs: UserPrefsTable;
  users: UsersTable;
  user_roles: UserRolesTable;
  invite_codes: InviteCodesTable;
  sessions: SessionsTable;
  operation_logs: OperationLogsTable;
  settings: SettingsTable;
  system_alerts: SystemAlertsTable;
  backup_runs: BackupRunsTable;
  materials: MaterialsTable;
  material_aliases: MaterialAliasesTable;
  suppliers: SuppliersTable;
  supplier_qualifications: SupplierQualificationsTable;
  attachments: AttachmentsTable;
  import_batches: ImportBatchesTable;
  imported_prices: ImportedPricesTable;
}

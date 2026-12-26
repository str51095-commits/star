export type Role = 'gm' | 'buyer' | 'finance' | 'warehouse' | 'admin' | 'pm';

export interface Me {
  id: number;
  name: string;
  phone: string;
  roles: Role[];
  roleLabels: string[];
  mustChangePassword: boolean;
}

export interface MePayload {
  user: Me;
  company: string;
}

export interface TodoItem {
  key: string;
  title: string;
  detail?: string | null;
  link: string;
  level: 'normal' | 'warn';
}

export type UserStatus = 'pending' | 'active' | 'disabled' | 'rejected';

export interface UserRow {
  id: number;
  name: string;
  phone: string;
  status: UserStatus;
  statusLabel: string;
  roles: Role[];
  roleLabels: string[];
  locked: boolean;
  createdAt: string;
  lastActiveAt: string | null;
}

export interface UserDetail {
  user: UserRow & {
    lockedUntil: string | null;
    mustChangePassword: boolean;
    approvedAt: string | null;
    rejectReason: string | null;
    disabledAt: string | null;
    disableReason: string | null;
    pushMode: 'none' | 'owner' | 'friend';
    pushTokenTail: string | null;
  };
  /** 没办完的事 */
  unfinished: Array<{ title: string; detail: string; link: string }>;
  devices: Array<{ id: number; userAgent: string | null; ip: string | null; createdAt: string; lastActiveAt: string }>;
  logs: Array<{ id: number; action: string; actionLabel: string; operator: string | null; detail: unknown; createdAt: string }>;
  roleOptions: Array<{ value: Role; label: string }>;
}

export interface InviteRow {
  id: number;
  code: string | null;
  state: 'active' | 'expired' | 'revoked';
  stateLabel: string;
  createdAt: string;
  expiresAt: string;
  creator: string;
  used: number;
}

export interface AlertRow {
  id: number;
  type: string;
  title: string;
  detail: string | null;
  createdAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
}

export interface SystemStatus {
  backup: {
    cosConfigured: boolean;
    last: null | {
      fileName: string;
      fileTime: string;
      size: number;
      status: 'uploaded' | 'failed' | 'local_only';
      statusLabel: string;
      error: string | null;
    };
    lastUploadedAt: string | null;
  };
  cert: { exists: boolean; validTo?: string; daysLeft?: number; subject?: string };
}

export interface MaterialRow {
  id: number;
  name: string;
  spec: string;
  category: string;
  priceUnit: string;
  stockUnit: string;
  unitsPerStock: string;
  lastPrice: string | null;
  /** 仓库里还有多少（库存单位） */
  stock: string;
}

export interface StockRow {
  id: number;
  name: string;
  spec: string;
  unit: string;
  quantity: string;
  low: boolean;
  lowStock: string | null;
}
export interface LedgerRow {
  id: number;
  materialId: number;
  name: string;
  spec: string;
  unit: string;
  change: string;
  balance: string;
  typeLabel: string;
  docNo: string;
  project: string | null;
  requester: string | null;
  operator: string;
  source: { text: string; link: string } | null;
  createdAt: string;
}
export type StockRequestStatus = 'pending' | 'done' | 'rejected' | 'cancelled';
export interface StockRequestRow {
  id: number;
  docNo: string;
  type: 'issue' | 'return';
  typeLabel: string;
  status: StockRequestStatus;
  statusLabel: string;
  project: string;
  creator: string;
  createdAt: string;
  lines: Array<{ name: string; quantity: string; unit: string }>;
}
export interface StockLog {
  id: number;
  actionLabel: string;
  operator: string | null;
  reason: string | null;
  createdAt: string;
}
export interface StockRequestDetail extends Omit<StockRequestRow, 'lines'> {
  remark: string | null;
  handler: string | null;
  handledAt: string | null;
  rejectReason: string | null;
  stockDocNo: string | null;
  items: Array<{ id: number; materialId: number; name: string; spec: string; unit: string; quantity: string; stock: string; short: boolean; list: { inList: boolean; need: string | null; issued: string | null; over: string | null } | null }>;
  can: Record<'confirm' | 'reject' | 'cancel', boolean>;
  logs: StockLog[];
}
export type StocktakeStatus = 'counting' | 'review' | 'done' | 'voided';
export interface StocktakeRow {
  id: number;
  docNo: string;
  status: StocktakeStatus;
  statusLabel: string;
  creator: string;
  createdAt: string;
  counted: number;
  different: number;
}
export interface StocktakeDetail {
  id: number;
  docNo: string;
  status: StocktakeStatus;
  statusLabel: string;
  version: number;
  creator: string;
  createdAt: string;
  submitter: string | null;
  submittedAt: string | null;
  reviewer: string | null;
  reviewedAt: string | null;
  returnReason: string | null;
  voidReason: string | null;
  stockDocNo: string | null;
  items: Array<{ materialId: number; name: string; spec: string; unit: string; book: string; actual: string; diff: string; reason: string; counter: string }>;
  /** 账上有货、还没填数的 */
  rest: Array<{ materialId: number; name: string; spec: string; unit: string; book: string }>;
  can: Record<'count' | 'void' | 'review', boolean>;
  selfCounted: boolean;
  logs: StockLog[];
}

export interface PricePoint {
  key: string;
  date: string;
  supplierId: number;
  supplier: string;
  project: string | null;
  unitPrice: string;
  quantity: string | null;
}

export interface MaterialDetail {
  mergedInto?: number;
  material: {
    id: number;
    name: string;
    spec: string;
    category: string;
    priceUnit: string;
    stockUnit: string;
    unitsPerStock: string;
    stock: string;
    lowStock: string | null;
    aliases: string[];
    priceUnitLocked: boolean;
  };
  suppliers: Array<{ id: number; name: string }>;
  stats: null | { count: number; last: PricePoint; min: string; avg: string };
  prices: PricePoint[];
  can: { edit: boolean; merge: boolean };
}

export type SupplierStatus = 'new' | 'normal' | 'paused' | 'blacklisted';

export interface SupplierRow {
  id: number;
  name: string;
  status: SupplierStatus;
  statusLabel: string;
  contact: string | null;
  phone: string | null;
  mainProducts: string | null;
}

export interface Qualification {
  id: number;
  type: 'license' | 'cert';
  name: string;
  expiresOn: string | null;
  daysLeft: number | null;
  files: Array<{ id: number; name: string; mime: string; size: number }>;
}

export interface StatsSum {
  orders: number;
  approved: string;
  paid: string;
  refund: string;
  unreceived: string;
  /** 预支、垫付、应酬 */
  expenses: string;
}
export interface StatsRow extends StatsSum {
  key: string;
  name: string;
}
export interface Stats {
  total: StatsSum;
  month: StatsRow[];
  project: StatsRow[];
  supplier: StatsRow[];
}
export interface SupplierStats {
  orders: number;
  /** 金额只有总经理、管理员和财务看得到，采购员是空的 */
  amount: string | null;
  refund: string | null;
  unreceived: string | null;
  /** 百分比；还算不出来时是空的 */
  onTime: { rate: string | null; orders: number };
  quality: string | null;
  rating: { average: string | null; count: number };
  comments: Array<{ id: number; stars: number; comment: string | null; user: string; orderNo: string; createdAt: string }>;
}

export interface SupplierDetail {
  stats: SupplierStats | null;
  accounts: null | Array<BankAccount & { id: number; lastPaidOn: string }>;
  supplier: {
    id: number;
    name: string;
    creditCode: string | null;
    contact: string | null;
    phone: string | null;
    address: string | null;
    mainProducts: string | null;
    invoiceInfo: string | null;
    status: SupplierStatus;
    statusLabel: string;
    statusReason: string | null;
    statusBy: string | null;
    statusAt: string | null;
  };
  qualifications: Qualification[];
  prices: null | Array<{
    key: string;
    date: string;
    materialId: number;
    material: string;
    priceUnit: string;
    unitPrice: string;
    quantity: string | null;
    project: string | null;
  }>;
  filesEnabled: boolean;
  can: { edit: boolean; setStatus: boolean };
}

export interface ImportSheetResult {
  type: 'suppliers' | 'materials' | 'prices';
  sheetName: string;
  total: number;
  success: number;
  skipped: number;
  errors: Array<{ row: number; message: string }>;
}
export interface ImportResult {
  committed: boolean;
  sheets: ImportSheetResult[];
  autoSuppliers: string[];
  autoMaterials: string[];
}
export interface ImportBatch {
  id: number;
  typeLabel: string;
  fileName: string;
  total: number;
  success: number;
  skipped: number;
  failed: number;
  by: string;
  createdAt: string;
  voidedBy: string | null;
  voidedAt: string | null;
  canVoid: boolean;
}

export interface Project {
  id: number;
  name: string;
  status: 'active' | 'ended';
  isStock: boolean;
  createdAt: string;
  endedAt: string | null;
  /** 项目经理 */
  manager: string | null;
  hasList: boolean;
}
export interface ListItem {
  seq: number;
  group: string;
  materialId: number;
  /** 清单上的写法 */
  name: string;
  spec: string;
  /** 物资库里的写法 */
  materialName: string;
  unit: string;
  quantity: string;
  issued: string;
  /** 提交了、仓管还没确认的 */
  pending: string;
  stock: string;
  over: string | null;
  state: 'none' | 'partial' | 'done' | 'over';
  /** 开采购单用：物资库里的名称和单位 */
  buy: { name: string; spec: string; priceUnit: string; stockUnit: string; unitsPerStock: string };
  /** 给这个项目买了多少；同一种物资占两行的，合在最后一行，前面的是空的 */
  bought: string | null;
  /** 其中还没到的，包括等审批的 */
  coming: string;
  /** 还差多少没买 */
  short: string;
  /** 比清单多买的 */
  overBought: string | null;
}
export interface ProjectDetail {
  project: { id: number; name: string; status: 'active' | 'ended'; isStock: boolean; managerId: number | null; manager: string | null };
  list: { version: number; by: string; at: string; items: ListItem[] } | null;
  /** 清单上没有、但领过的 */
  extra: Array<{ materialId: number; name: string; spec: string; unit: string; issued: string }>;
  files: Array<OrderFile & { at: string }>;
  /** 只有总经理、管理员和财务有 */
  spending: { orders: number; approved: string; paid: string; expenses: string; total: string; /** 用掉的料按平均买价值多少 */ used: string; /** 没有买价、算不出来的有几种 */ unpriced: number } | null;
  managers: Array<{ id: number; name: string }> | null;
  logs: Array<{ id: number; label: string; note: string; operator: string | null; at: string }>;
  can: Record<'editList' | 'assign' | 'issue', boolean>;
}
export interface ListReadResult {
  source: 'text' | 'ocr';
  truncated: boolean;
  items: Array<{ group: string; name: string; spec: string; unit: string; quantity: string; match: { id: number; name: string; spec: string; stockUnit: string } | null }>;
}

export type OrderStatus = 'draft' | 'to_fill' | 'pending' | 'rejected' | 'to_pay' | 'revising' | 'to_receive' | 'partial' | 'to_invoice' | 'done' | 'voided';
export type DeliveryType = 'warehouse' | 'site';

export interface OrderContent {
  projectId: number | null;
  supplierId: number | null;
  items: Array<{ materialId: number; unitPrice: string; quantity: string; unitKey: string }>;
  freight: string;
  /** 总金额里已经减掉 */
  discount: string;
  expectedOn: string | null;
  deliveryType: DeliveryType;
  address: string;
  receiver: string;
  remark: string;
  urgent: boolean;
  urgentReason: string;
}

export interface Compare {
  last: string;
  lastDate: string;
  lastSupplier: string;
  min?: string;
  avg?: string;
  count?: number;
}
export interface PriceChange {
  diff: string;
  pct: string;
  over: boolean;
}
export interface OrderFlags {
  urgent: boolean;
  newSupplier: boolean;
  overRise: boolean;
  maxPct: string | null;
}

export interface OrderRow {
  id: number;
  orderNo: string | null;
  status: OrderStatus;
  statusLabel: string;
  summary: string;
  project: string | null;
  supplier: string | null;
  creator: string;
  total: string;
  urgent: boolean;
  time: string;
  overdueDays: number;
  exception: boolean;
  canEdit: boolean;
}

export interface PendingRow {
  id: number;
  orderNo: string;
  version: number;
  summary: string;
  project: string;
  supplier: string;
  creator: string;
  total: string;
  submittedAt: string;
  flags: OrderFlags;
  /** 有材料买得比项目清单多 */
  overList: boolean;
  batch: boolean;
}

export interface OrderItem {
  materialId: number;
  name: string;
  spec: string;
  priceUnit: string;
  stockUnit: string;
  unitsPerStock: string;
  unitKey: string;
  unitPrice: string;
  quantity: string;
  amount: string | null;
  compare: Compare | null;
  /** 仓库还有多少；付款以后不显示 */
  stock: string | null;
  /** 和项目用料清单比；只有待审批的、项目有清单的才有 */
  list: null | { inList: boolean; need: string | null; have: string | null; over: string | null };
  change: PriceChange | null;
}
export interface OrderFile {
  id: number;
  name: string;
  mime: string;
  size: number;
}
/** full 为假时只给后 4 位；full 为真但 account 是空，说明解不开（密钥换过） */
export interface BankAccount {
  holder: string;
  bank: string;
  tail: string;
  account: string | null;
  full: boolean;
}
export type ExpenseType = 'advance' | 'reimburse' | 'entertain';
export type ExpenseStatus = 'pending' | 'rejected' | 'to_pay' | 'to_settle' | 'settling' | 'to_balance' | 'done' | 'voided';
export interface ExpenseRow {
  id: number;
  docNo: string;
  type: ExpenseType;
  typeLabel: string;
  status: ExpenseStatus;
  statusLabel: string;
  reason: string;
  project: string | null;
  amount: string;
  creator: string;
  submittedAt: string;
}
export interface ExpenseDetail {
  id: number;
  docNo: string;
  type: ExpenseType;
  typeLabel: string;
  status: ExpenseStatus;
  statusLabel: string;
  version: number;
  project: { id: number; name: string } | null;
  reason: string;
  occurredOn: string | null;
  amount: string;
  actualAmount: string | null;
  settleNote: string | null;
  balance: { kind: 'refund' | 'topup'; amount: string } | null;
  due: string | null;
  creator: string;
  submittedAt: string;
  approver: string | null;
  approvedAt: string | null;
  settleApprover: string | null;
  settleApprovedAt: string | null;
  rejectReason: string | null;
  voidReason: string | null;
  voidedBy: string | null;
  voidedAt: string | null;
  payments: Array<{ id: number; kind: 'pay' | 'topup' | 'refund'; kindLabel: string; amount: string; paidOn: string; by: string; voided: boolean; voidReason: string | null }>;
  files: OrderFile[];
  receipts: OrderFile[];
  filesEnabled: boolean;
  today: string;
  logs: Array<{ id: number; label: string; by: string | null; at: string; reason: string | null }>;
  can: Record<'edit' | 'settle' | 'files' | 'approve' | 'pay' | 'voidPayment' | 'receipts' | 'void', boolean>;
}
export interface PaymentForm {
  id: number;
  orderNo: string;
  version: number;
  summary: string;
  urgent: boolean;
  amount: string;
  supplier: string;
  today: string;
  last: { holder: string; bank: string; account: string; tail: string; paidOn: string } | null;
  filesEnabled: boolean;
  noContract: boolean;
}
export interface UnreceivedRow {
  id: number;
  orderNo: string;
  summary: string;
  project: string | null;
  supplier: string | null;
  creator: string;
  amount: string;
  partial: boolean;
  paidOn: string;
  expectedOn: string | null;
  overdueDays: number;
}
export interface Unreceived {
  total: number;
  amount: string;
  overdue: number;
  items: UnreceivedRow[];
}
export interface ReceivingRow {
  id: number;
  orderNo: string;
  statusLabel: string;
  partial: boolean;
  summary: string;
  project: string | null;
  supplier: string;
  creator: string;
  mine: boolean;
  expectedOn: string | null;
  overdueDays: number;
  deliveryType: DeliveryType;
  address: string | null;
}
export type ExceptionMethod = 'resend' | 'exchange' | 'refund';
interface Voided {
  by: string | null;
  at: string;
  reason: string | null;
}
export interface OrderException {
  id: number;
  itemId: number;
  type: 'rejected' | 'short';
  typeLabel: string;
  name: string;
  unit: string;
  quantity: string;
  note: string | null;
  method: ExceptionMethod | null;
  methodLabel: string | null;
  closed: boolean;
  /** 补货、换货的还差多少 */
  left: string;
  /** 赠送的，不用退钱 */
  free: boolean;
  refundId: number | null;
  canChange: boolean;
  refundDue: boolean;
  /** 数量 × 单价 */
  amount: string;
}
export interface Receiving {
  overdueDays: number;
  items: Array<{ id: number; name: string; spec: string; unit: string; quantity: string; accepted: string; awaiting: string; canShort: string }>;
  deliveries: Array<{
    id: number;
    batchNo: number;
    on: string;
    type: DeliveryType;
    remark: string | null;
    by: string;
    at: string;
    voided: Voided | null;
    items: Array<{ name: string; unit: string; received: string; accepted: string; reason: string | null }>;
    photos: OrderFile[];
    docs: Array<{ no: string; type: string }>;
  }>;
  exceptions: OrderException[];
  refunds: Array<{ id: number; amount: string; on: string; by: string; at: string; voided: Voided | null; fileCount: number; files: OrderFile[] | null }>;
  invoices: OrderFile[] | null;
  invoiceCount: number;
  invoiceDone: { by: string; at: string } | null;
  doneAt: string | null;
  rating: { stars: number; comment: string | null; at: string } | null;
}
export interface OrderDetail {
  order: {
    id: number;
    orderNo: string | null;
    status: OrderStatus;
    statusLabel: string;
    rev: number;
    version: number;
    project: { id: number; name: string } | null;
    supplier: { id: number; name: string; status: SupplierRow['status']; statusLabel: string } | null;
    freight: string;
    discount: string;
    total: string;
    urgent: boolean;
    urgentReason: string | null;
    expectedOn: string | null;
    deliveryType: DeliveryType;
    address: string | null;
    receiver: string | null;
    remark: string | null;
    creator: string;
    submitter: string | null;
    submittedAt: string | null;
    approver: string | null;
    approvedAt: string | null;
    rejectReason: string | null;
    voidReason: string | null;
    voidedBy: string | null;
    voidedAt: string | null;
  };
  items: OrderItem[];
  flags: OrderFlags;
  content: OrderContent | null;
  /** 合同；仓管和项目经理看不到的是空的 */
  files: OrderFile[] | null;
  filesEnabled: boolean;
  payment: null | {
    amount: string;
    paidOn: string;
    by: string;
    at: string;
    account: BankAccount | null;
    receiptCount: number;
    receipts: OrderFile[] | null;
  };
  receiving: Receiving | null;
  logs: Array<{ id: number; action: string; label: string; by: string | null; at: string; detail: Record<string, unknown> | null }>;
  can: Record<'edit' | 'handoff' | 'remove' | 'approve' | 'revise' | 'void' | 'delivery' | 'files' | 'copy' | 'pay' | 'voidPayment' | 'receipts' | 'receive' | 'voidDelivery' | 'exceptions' | 'refund' | 'invoices' | 'rate', boolean>;
}

export interface OrderForm {
  prefs: { project: { id: number; name: string } | null; deliveryType: DeliveryType; address: string; receiver: string } | null;
  suppliers: Array<{ id: number; name: string; status: SupplierRow['status']; statusLabel: string }>;
  materials: MaterialRow[];
  filesEnabled: boolean;
}

export interface PushStatus {
  configured: boolean;
  workerAlive: boolean;
  used: number;
  limit: number;
  pausedUntil: string | null;
  missing: Array<{ id: number; name: string; roles: string[] }>;
}
export interface PushRow {
  id: number;
  event: string;
  title: string;
  status: 'queued' | 'sending' | 'sent' | 'delivered' | 'unconfirmed' | 'failed' | 'skipped';
  statusLabel: string;
  attempts: number;
  error: string | null;
  nextAt: string | null;
  sentAt: string | null;
  createdAt: string;
  user: string;
  orderNo: string | null;
}

/** 从合同里读出来的内容；没读出来的是空的 */
export interface ContractItem {
  name: string;
  spec: string;
  unit: string;
  quantity: string;
  unitPrice: string;
  amount: string;
  /** 数量 × 单价 和合同金额是否一致 */
  matches: boolean | null;
  /** 合同另外写的件数：组件按瓦计价时，quantity 是总瓦数，这里是多少块 */
  pieces: { quantity: string; unit: string } | null;
  match: Pick<MaterialRow, 'id' | 'name' | 'spec' | 'priceUnit' | 'stockUnit' | 'unitsPerStock'> | null;
}
export interface ContractResult {
  source: 'text' | 'ocr';
  truncated: boolean;
  supplier: { name: string; contact: string; phone: string; match: { id: number; name: string; status: SupplierStatus } | null };
  items: ContractItem[];
  total: string;
  totalMatches: boolean | null;
  freight: string;
  freightNote: string;
  /** 合同写了优惠时，各项相加比合计多出来的钱 */
  discount: string;
  expectedOn: string | null;
}

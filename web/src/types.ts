export type Role = 'gm' | 'buyer' | 'finance' | 'warehouse' | 'admin';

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
  };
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

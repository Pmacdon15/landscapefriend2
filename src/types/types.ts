import type { DbInvoiceResult, RevenueStats } from "@/db/queries/invoices";
import type {
  Address,
  Assignment,
  Client,
  CompletedJob,
  OneTimeService,
  Schedule,
} from "@/zod/schemas";

export interface ClientRow {
  id: string;
  org_id: string;
  name: string;
  email: string | null;
  phone: string | null;
  status: string;
  created_at: Date;
  updated_at: Date;
}

export interface AddressRow {
  id: string;
  client_id: string;
  street: string;
  city: string;
  state: string | null;
  zip: string | null;
  status: "active" | "disabled" | "deleted";
  assigned_to: string | null;
  assigned_member_ids: string[] | null;
  created_at: Date;
  updated_at: Date;
  org_id?: string;
}

export interface ScheduleRow {
  id: string;
  address_id: string;
  day_of_week: number | null;
  frequency: string;
  first_cut_date: Date;
  next_cut_date?: Date;
  notes: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface OneTimeServiceRow {
  id: string;
  address_id: string;
  org_id: string;
  name: string;
  service_type: string;
  service_date: string;
  notes: string | null;
  assigned_member_ids: string[] | null;
  completed_job_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface RouteOrderRow {
  address_id: string;
  org_id: string;
  sort_order: number;
  created_at: Date;
  updated_at: Date;
}

export interface AssignmentRow {
  id: string;
  address_id: string;
  org_id: string;
  user_id?: string;
  user_ids?: string[];
  scheduled_date: string;
  created_at: Date;
  updated_at: Date;
}

export interface CompletedJobRow {
  id: string;
  address_id: string;
  org_id: string;
  service_type: "grass" | "snow";
  assigned_to: string | null;
  assigned_member_ids: string[] | null;
  completed_by: string | null;
  completed_at: Date;
  scheduled_date: Date | null;
  notes: string | null;
  created_at: Date;
  updated_at: Date;
}

export type Point = { x: number; y: number };

export interface SiteMapRow {
  id: string;
  address_id: string;
  name: string | null;
  notes: string | null;
  blob_path: string | null;
  map_data: Point[][] | null;
  created_at: Date;
  updated_at: Date;
}

export interface CompletionPhotoRow {
  id: string;
  completed_job_id: string;
  blob_path: string;
  created_at: Date;
}

export type OptimisticAction =
  | { type: "search-submitted"; query: string; clients?: Client[] }
  | { type: "select-client"; client: Client }
  | { type: "add-client"; client: Client }
  | { type: "edit-client"; client: Client }
  | { type: "delete-client"; clientId: string; defaultClients?: Client[] }
  | { type: "move-client"; clientId: string; direction: "up" | "down" }
  | { type: "update-assignee"; addressId: string; userIds: string[] | null }
  | {
      type: "update-schedule";
      addressId: string;
      frequency: string;
      firstCutDate: string;
      notes?: string;
    }
  | { type: "delete-schedule"; addressId: string }
  | {
      type: "add-one-time-service";
      addressId: string;
      service: OneTimeService;
    }
  | {
      type: "update-one-time-service";
      addressId: string;
      service: OneTimeService;
    }
  | { type: "delete-one-time-service"; addressId: string; serviceId: string };

export type OptimisticServiceAction =
  | { type: "reorder"; cuts: CutListItem[] }
  | {
      type: "complete";
      addressId: string;
      timestamp: Date;
      currentUserId: string;
      serviceType: string;
      scheduledDate: Date;
      oneTimeServiceId?: string;
    }
  | { type: "update-search"; value: string }
  | { type: "optimistic-filter"; cuts: CutListItem[] }
  | { type: "select-client"; value: string; cuts: CutListItem[] };

export type {
  Address,
  Assignment,
  Client,
  CompletedJob,
  OneTimeService,
  Schedule,
};

export interface ClientCardProps {
  client: Client;
  members: { id: string; name: string }[];
  setOptimistic: (action: OptimisticAction) => void;
  isAdmin: boolean;
  clientIdPromise: Promise<string>;
  searchPromise: Promise<string>;
  isLastClient: boolean;
  reorder?: ClientReorderControls;
}

/** Up/down controls for the roster order (#111); absent when filtering. */
export interface ClientReorderControls {
  canMoveUp: boolean;
  canMoveDown: boolean;
}

export interface ClientCardHeaderProps {
  client: Client;
  members: { id: string; name: string }[];
  setOptimistic: (action: OptimisticAction) => void;
  clientIdPromise: Promise<string>;
  searchPromise: Promise<string>;
  isLastClient: boolean;
  reorder?: ClientReorderControls;
}

export interface ClientCardContactProps {
  email?: string | null;
  phone?: string | null;
}

export interface CutListItem {
  client: {
    id: string;
    name: string;
  };
  address: Address;
  otsId?: string;
}

export interface DbClientResult extends Client {
  total_count: number;
}

export interface AddClientModalProps {
  members: { id: string; name: string }[];
  setOptimistic: (action: OptimisticAction) => void;
}

export interface AddressFormValue {
  key: string;
  street: string;
  city: string;
  state: string;
  zip: string;
  assigned_to: string;
  assigned_member_ids?: string[];
}

export interface PastServicesStats {
  totalCuts: number;
  cutsByUser: {
    user_name: string;
    user_id: string | null;
    count: number;
  }[];
  cutsByServiceType: {
    service_type: string;
    count: number;
  }[];
  cutsByDay: {
    date: Date;
    count: number;
  }[];
}

export interface PastServiceItem extends CompletedJobRow {
  client_name: string;
  client_id: string;
  street: string;
  city: string;
  completed_by_name: string | null;
  assigned_to_name: string | null;
  photos: {
    id: string;
    blob_path: string;
    created_at: Date;
  }[];
}

export interface MonthlyStats {
  monthName: string;
  totalCompleted: number;
  userStats: {
    id: string;
    name: string;
    completed: number;
    scheduled: number;
  }[];
}

export interface PastServicesStats {
  totalCuts: number;
  cutsByUser: {
    user_name: string;
    user_id: string | null;
    count: number;
  }[];
  cutsByServiceType: {
    service_type: string;
    count: number;
  }[];
  cutsByDay: {
    date: Date;
    count: number;
  }[];
}

export interface PastServiceItem extends CompletedJobRow {
  client_name: string;
  client_id: string;
  street: string;
  city: string;
  completed_by_name: string | null;
  assigned_to_name: string | null;
  photos: {
    id: string;
    blob_path: string;
    created_at: Date;
  }[];
}

export interface MonthlyStats {
  monthName: string;
  totalCompleted: number;
  userStats: {
    id: string;
    name: string;
    completed: number;
    scheduled: number;
  }[];
}
export type UserMonthlyStatRow = {
  id: string;
  name: string;
  completed: number;
  scheduled: number;
};
export interface ServiceSearchBarProps {
  items: CutListItem[];
  optimisticValue: string;
  setOptimistic: (action: OptimisticServiceAction) => void;
  date: Date;
  userId?: string | null;
}

export interface OrgInfo {
  name: string;
  logoUrl: string | null;
}

export interface InvoicesContainerProps {
  invoicesPromise: Promise<DbInvoiceResult[]>;
  revenueStatsPromise: Promise<RevenueStats[]>;
  nextInvoiceNumberPromise: Promise<string>;
  organizationInfoPromise: Promise<OrgInfo | null>;
  searchPromise: Promise<string>;
  statusPromise: Promise<string>;
  hasSendInvoicesPromise: Promise<boolean>;
  invoiceIdPromise: Promise<string>;
}

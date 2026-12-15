export type AccountOrderStatus = 'pending' | 'placed' | 'failed';
export type AccountExitPlanKind = 'tp' | 'sl';
export type AccountExitPlanStatus = 'pending' | 'placed' | 'cancelled' | 'filled' | 'failed';

export interface CreateAccountOrder {
  readonly exchangeAccountId: string;
  readonly signalId: string;
  readonly clientOid: string;
  readonly market: string;
  readonly direction: 'long' | 'short';
  readonly requestedQuantity: string;
}

export interface AccountOrder extends CreateAccountOrder {
  readonly id: string;
  readonly entryOrderId?: string;
  readonly filledQuantity?: string;
  readonly status: AccountOrderStatus;
  readonly errorMessage?: string;
}

export interface CreateAccountExitPlan {
  readonly accountOrderId: string;
  readonly kind: AccountExitPlanKind;
  readonly tpIndex?: number;
  readonly clientOid: string;
  readonly triggerPrice: string;
  readonly plannedQuantity: string;
}

export interface AccountExitPlan extends CreateAccountExitPlan {
  readonly id: string;
  readonly planOrderId?: string;
  readonly filledQuantity: string;
  readonly lastEventId?: string;
  readonly status: AccountExitPlanStatus;
  readonly errorMessage?: string;
}

export interface UpdateAccountExitPlanFromExchangeEvent {
  readonly id: string;
  readonly planOrderId: string;
  readonly lastEventId: string;
  readonly filledQuantity: string;
  readonly status: Extract<AccountExitPlanStatus, 'filled' | 'cancelled' | 'placed' | 'failed'>;
}

export interface AccountOrderRepository {
  createOrder(order: CreateAccountOrder): Promise<AccountOrder>;
  markOrderAccepted(id: string, entryOrderId: string): Promise<void>;
  markOrderPlaced(id: string, entryOrderId: string, filledQuantity: string): Promise<void>;
  markOrderFailed(id: string, errorMessage: string): Promise<void>;
  createExitPlan(plan: CreateAccountExitPlan): Promise<AccountExitPlan>;
  markExitPlanPlaced(id: string, planOrderId: string): Promise<void>;
  markExitPlanFailed(id: string, errorMessage: string): Promise<void>;
  markExitPlanCancelled(id: string): Promise<void>;
  findOrderById(id: string): Promise<AccountOrder | undefined>;
  findExitPlanByClientOid(clientOid: string): Promise<AccountExitPlan | undefined>;
  findExitPlansByAccountOrderId(accountOrderId: string): Promise<readonly AccountExitPlan[]>;
  updateExitPlanFromExchangeEvent(update: UpdateAccountExitPlanFromExchangeEvent): Promise<boolean>;
}

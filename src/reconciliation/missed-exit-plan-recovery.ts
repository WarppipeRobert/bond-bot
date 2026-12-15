import type { Pool } from 'pg';
import type { ExchangeAccount } from '../accounts/account-repository.js';
import type { CredentialEncryptor } from '../accounts/credential-encryptor.js';
import type { PostgresAccountRepository } from '../accounts/postgres-account-repository.js';
import { BitgetClient } from '../exchanges/bitget/bitget-client.js';
import type { PostgresAccountOrderRepository } from '../orders/postgres-account-order-repository.js';
import type { ExitPlanNotifier } from '../exchanges/bitget/bitget-exit-plan-reconciler.js';

export interface MissedPlanNotification {
  readonly exchangeAccountId: string;
  readonly kind: 'tp' | 'sl';
  readonly market: string;
  readonly direction: 'long' | 'short';
  readonly triggerPrice: string;
  readonly filledQuantity: string;
}

interface BitgetHistoryPlan {
  readonly orderId: string;
  readonly planStatus: string;
  readonly size: string;
}

interface OrderRow {
  readonly id: string;
  readonly direction: 'long' | 'short';
  readonly market: string;
  readonly exchange_account_id: string;
}

export class MissedExitPlanRecovery {
  public constructor(
    private readonly pool: Pool,
    private readonly accountRepository: PostgresAccountRepository,
    private readonly orderRepository: PostgresAccountOrderRepository,
    private readonly credentialEncryptor: CredentialEncryptor,
    private readonly onMissedPlan: ExitPlanNotifier
  ) {}

  public async run(): Promise<void> {
    const accounts = await this.accountRepository.listActive();
    for (const account of accounts) {
      // This recovery implementation uses the Bitget plan-history API. Bybit
      // accounts are handled by their own exchange-specific recovery path.
      if (account.exchange !== 'bitget') continue;
      try {
        await this.reconcileAccount(account);
      } catch (error) {
        console.error(`[Recovery] Error reconciling account "${account.name}":`, error);
      }
    }
  }

  private async reconcileAccount(account: ExchangeAccount): Promise<void> {
    const client = new BitgetClient({
      apiKey: this.credentialEncryptor.decrypt(account.apiKey),
      apiSecret: this.credentialEncryptor.decrypt(account.apiSecret),
      passphrase: this.credentialEncryptor.decrypt(account.passphrase)
    });

    // Fetch currently pending plans from Bitget
    const pendingPlans = await client.getPendingExitPlans();
    const pendingIds = new Set(pendingPlans.map((p) => p.orderId));

    // Find all account orders for this exchange account
    const ordersResult = await this.pool.query<OrderRow>(
      'SELECT id, direction, market, exchange_account_id FROM account_orders WHERE exchange_account_id = $1',
      [account.id]
    );

    for (const order of ordersResult.rows) {
      const plans = await this.orderRepository.findExitPlansByAccountOrderId(order.id);
      const activePlans = plans.filter((p) => p.status === 'placed' || p.status === 'pending');

      for (const plan of activePlans) {
        if (!plan.planOrderId) continue;
        if (pendingIds.has(plan.planOrderId)) continue; // still active on exchange

        // Not pending anymore — check history for this market
        const historyMap = await this.fetchHistoryByMarket(client, order.market);
        const historyPlan = historyMap.get(plan.planOrderId);

        if (historyPlan !== undefined) {
          if (historyPlan.planStatus === 'executed') {
            console.log(`[Recovery] Plan ${plan.id} (${plan.kind} @ ${plan.triggerPrice}) was executed — recovering...`);
            const updated = await this.orderRepository.updateExitPlanFromExchangeEvent({
              id: plan.id,
              planOrderId: plan.planOrderId,
              lastEventId: `recovery-${Date.now()}`,
              filledQuantity: historyPlan.size,
              status: 'filled'
            });
            if (updated) {
              this.onMissedPlan({
                exchangeAccountId: account.id,
                accountOrderId: plan.accountOrderId,
                kind: plan.kind,
                market: order.market,
                direction: order.direction,
                triggerPrice: plan.triggerPrice,
                filledQuantity: historyPlan.size
              });
            }
          } else if (historyPlan.planStatus === 'cancelled') {
            console.log(`[Recovery] Plan ${plan.id} (${plan.kind} @ ${plan.triggerPrice}) was cancelled — marking cancelled.`);
            await this.orderRepository.markExitPlanCancelled(plan.id);
          }
        } else {
          console.warn(`[Recovery] Plan ${plan.id} (${plan.kind} @ ${plan.triggerPrice}) not found in recent history — keeping status unchanged.`);
        }
      }
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async fetchHistoryByMarket(client: BitgetClient, symbol: string): Promise<Map<string, BitgetHistoryPlan>> {
    const path = `/api/v2/mix/order/orders-plan-history?symbol=${encodeURIComponent(symbol)}&planType=profit_loss&productType=USDT-FUTURES&limit=50`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await (client as any).get(path) as { entrustedList?: BitgetHistoryPlan[] };
    const list = res.entrustedList ?? [];
    return new Map(list.map((p) => [p.orderId, p]));
  }
}

import 'dotenv/config';
import { Pool } from 'pg';
import { requireValue } from '../src/config/config.js';
import { PostgresAccountRepository } from '../src/accounts/postgres-account-repository.js';
import { PostgresAccountOrderRepository } from '../src/orders/postgres-account-order-repository.js';
import { BitgetClient } from '../src/exchanges/bitget/bitget-client.js';
import { CredentialEncryptor } from '../src/accounts/credential-encryptor.js';

const pool = new Pool({ connectionString: requireValue(process.env, 'DATABASE_URL') });
const encryptionKey = requireValue(process.env, 'CREDENTIAL_ENCRYPTION_KEY');
const encryptor = new CredentialEncryptor(encryptionKey);
const accountRepo = new PostgresAccountRepository(pool);
const orderRepo = new PostgresAccountOrderRepository(pool);

interface BitgetHistoryPlan {
  readonly orderId: string;
  readonly clientOid: string;
  readonly planStatus: string;
  readonly size: string;
}

async function fetchHistoryPlans(client: BitgetClient, symbol: string): Promise<Map<string, BitgetHistoryPlan>> {
  const path = `/api/v2/mix/order/orders-plan-history?symbol=${encodeURIComponent(symbol)}&planType=profit_loss&productType=USDT-FUTURES&limit=50`;
  // Use a typed public helper via the existing get-pending pattern
  // We need to call the endpoint - use cancelExitPlans workaround via fetch directly
  // Actually: BitgetClient doesn't expose history. Use raw fetch with credentials (workaround via extend).
  // Best approach: cast client to any for this one-off admin script
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res = await (client as any).get(path) as { entrustedList?: BitgetHistoryPlan[] };
  const list = res.entrustedList ?? [];
  return new Map(list.map((p) => [p.orderId, p]));
}

async function main() {
  const accounts = await accountRepo.listActive();
  if (accounts.length === 0) {
    console.log('No active accounts found');
    return;
  }
  const account = accounts[0]!;
  const client = new BitgetClient({
    apiKey: encryptor.decrypt(account.apiKey),
    apiSecret: encryptor.decrypt(account.apiSecret),
    passphrase: encryptor.decrypt(account.passphrase)
  });

  // Get active plans from Bitget using the public API
  const pendingList = await client.getPendingExitPlans();
  const pendingIds = new Set(pendingList.map((p) => p.orderId));
  console.log(`Found ${pendingList.length} pending plans on Bitget.`);

  // Get all local orders for this account
  const ordersResult = await pool.query<{ id: string; direction: string; market: string }>(
    'SELECT id, direction, market FROM account_orders WHERE exchange_account_id = $1',
    [account.id]
  );
  const localOrders = ordersResult.rows;

  for (const order of localOrders) {
    const plans = await orderRepo.findExitPlansByAccountOrderId(order.id);
    // Only 'placed' or 'pending' are active local states (no 'executing' state in the domain)
    const activePlans = plans.filter((p) => p.status === 'placed' || p.status === 'pending');

    for (const plan of activePlans) {
      if (!plan.planOrderId) continue;

      if (pendingIds.has(plan.planOrderId)) {
        console.log(`Plan ${plan.id} (${plan.kind} @ ${plan.triggerPrice}) is still pending on Bitget.`);
        continue;
      }

      // Fetch history for the specific market of this order
      const historyMap = await fetchHistoryPlans(client, order.market);
      const historyPlan = historyMap.get(plan.planOrderId);

      if (historyPlan !== undefined) {
        console.log(`Plan ${plan.id} found in Bitget history: status = ${historyPlan.planStatus}`);

        if (historyPlan.planStatus === 'executed') {
          console.log(`Plan ${plan.id} was executed! Updating local state and notifying user...`);

          await orderRepo.updateExitPlanFromExchangeEvent({
            id: plan.id,
            planOrderId: plan.planOrderId,
            lastEventId: `recovery-${Date.now()}`,
            filledQuantity: historyPlan.size,
            status: 'filled'
          });

          const TELEGRAM_BOT_TOKEN = process.env['TELEGRAM_BOT_TOKEN'] ?? '';
          if (TELEGRAM_BOT_TOKEN.length === 0) {
            console.warn('TELEGRAM_BOT_TOKEN not set, skipping notification');
          } else {
            const kindLabel = plan.kind === 'tp' ? '🟢 Take Profit' : '🔴 Stop Loss';
            const directionLabel = order.direction === 'long' ? 'Long' : 'Short';
            const message = [
              `Account: ${account.name}`,
              `${kindLabel} triggered!`,
              `Market: ${order.market}`,
              `Direction: ${directionLabel}`,
              `Price: ${plan.triggerPrice}`,
              `Quantity: ${historyPlan.size}`
            ].join('\n');

            await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: account.telegramUserId, text: message })
            });
            console.log(`Notification sent for ${plan.kind} @ ${plan.triggerPrice}`);
          }

        } else if (historyPlan.planStatus === 'cancelled') {
          console.log(`Plan ${plan.id} was cancelled. Updating local state...`);
          await orderRepo.markExitPlanCancelled(plan.id);
        }
      } else {
        console.log(`Plan ${plan.id} (${plan.kind} @ ${plan.triggerPrice}) not in pending and not in recent history. Marking cancelled...`);
        await orderRepo.markExitPlanCancelled(plan.id);
      }
    }
  }

  console.log('Reconciliation complete.');
}

main().catch(console.error).finally(() => pool.end());

import 'dotenv/config';
import { Pool } from 'pg';
import { requireValue } from '../src/config/config.js';
import { PostgresAccountRepository } from '../src/accounts/postgres-account-repository.js';
import { CredentialEncryptor } from '../src/accounts/credential-encryptor.js';
import { BitgetClient } from '../src/exchanges/bitget/bitget-client.js';

const pool = new Pool({ connectionString: requireValue(process.env, 'DATABASE_URL') });
const repo = new PostgresAccountRepository(pool);
const encryptor = new CredentialEncryptor(requireValue(process.env, 'CREDENTIAL_ENCRYPTION_KEY'));

async function main() {
  const accounts = await repo.listActive();
  if (accounts.length === 0) {
    console.log("No active accounts found");
    return;
  }
  const account = accounts[0]!;
  const client = new BitgetClient({
    apiKey: encryptor.decrypt(account.apiKey),
    apiSecret: encryptor.decrypt(account.apiSecret),
    passphrase: encryptor.decrypt(account.passphrase)
  });
  
  // Get history plans
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await (client as any).get('/api/v2/mix/order/orders-plan-history?symbol=XRPUSDT&planType=profit_loss&productType=USDT-FUTURES&limit=5');
  console.log("History Plans for XRPUSDT:", JSON.stringify(result, null, 2));
}

main().catch(console.error).finally(() => pool.end());

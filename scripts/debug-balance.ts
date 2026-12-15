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
  
  const balance = await client.getAvailableBalance({
    symbol: 'ETHUSDT',
    productType: 'USDT-FUTURES',
    marginCoin: 'USDT'
  });
  
  const maxOpenLong = await client.getMaximumOpenableQuantity({
    symbol: 'ETHUSDT',
    productType: 'USDT-FUTURES',
    marginCoin: 'USDT'
  }, 'long');
  
  console.log("Available Balance:", balance, "USDT");
  console.log("Max Open Long:", maxOpenLong, "ETH");
}

main().catch(console.error).finally(() => pool.end());

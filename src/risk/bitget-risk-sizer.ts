import type { BitgetContractConfig, BitgetMarket } from '../exchanges/bitget/bitget-client.js';

export interface BitgetRiskSizingClient {
  getAvailableBalance(market: BitgetMarket): Promise<string>;
  getMaximumOpenableQuantity(market: BitgetMarket, direction: 'long' | 'short'): Promise<string>;
  getContractConfig(market: BitgetMarket): Promise<BitgetContractConfig>;
}

export interface BitgetRiskSizingRequest {
  readonly market: BitgetMarket;
  readonly direction: 'long' | 'short';
  readonly riskPercent: string;
  readonly entryPrice: string;
  readonly stopLoss: string;
}

interface ExactDecimal {
  readonly coefficient: bigint;
  readonly scale: number;
}

export class BitgetRiskSizer {
  public constructor(private readonly client: BitgetRiskSizingClient) {}

  public async size(request: BitgetRiskSizingRequest): Promise<string> {
    const [available, config] = await Promise.all([
      this.client.getAvailableBalance(request.market),
      this.client.getContractConfig(request.market)
    ]);
    const riskPercent = parsePositiveDecimal(request.riskPercent, 'Signal riskPercent');
    const entryPrice = parsePositiveDecimal(request.entryPrice, 'Signal entryPrice');
    const stopLoss = parsePositiveDecimal(request.stopLoss, 'Signal stopLoss');
    const distance = absoluteDifference(entryPrice, stopLoss);
    if (distance.coefficient === 0n) throw new Error('Signal entryPrice and stopLoss must differ');

    const quantity = quantizeDown(
      divide(multiply(requireAvailableBalance(available), riskPercent), multiply({ coefficient: 100n, scale: 0 }, distance)),
      config
    );
    const capacity = parseNonNegativeDecimal(
      await this.client.getMaximumOpenableQuantity(request.market, request.direction),
      'Bitget maximum opening capacity'
    );
    if (compareDecimals(parseNonNegativeDecimal(quantity, 'Risk quantity'), capacity) > 0) {
      throw new Error('Risk quantity exceeds Bitget maximum opening capacity');
    }
    return quantity;
  }
}

function quantizeDown(value: ExactDecimal, config: BitgetContractConfig): string {
  if (!Number.isInteger(config.volumePlace) || config.volumePlace < 0 || config.volumePlace > 100) {
    throw new Error('Bitget contract size precision is invalid');
  }
  const multiplier = parsePositiveDecimal(config.sizeMultiplier, 'Bitget contract size multiplier');
  if (multiplier.scale > config.volumePlace) throw new Error('Bitget contract size multiplier exceeds size precision');
  const scale = Math.max(value.scale, multiplier.scale);
  const valueAtScale = value.coefficient * powerOfTen(scale - value.scale);
  const multiplierAtScale = multiplier.coefficient * powerOfTen(scale - multiplier.scale);
  const multiples = valueAtScale / multiplierAtScale;
  if (multiples === 0n) throw new Error('Risk quantity is below the contract size multiplier');
  return formatDecimal({ coefficient: multiples * multiplier.coefficient, scale: multiplier.scale });
}

function multiply(left: ExactDecimal, right: ExactDecimal): ExactDecimal {
  return normalizeDecimal({ coefficient: left.coefficient * right.coefficient, scale: left.scale + right.scale });
}

function divide(left: ExactDecimal, right: ExactDecimal): ExactDecimal {
  if (right.coefficient === 0n) throw new Error('Decimal division by zero');
  const precision = 100;
  return normalizeDecimal({
    coefficient: left.coefficient * powerOfTen(right.scale + precision),
    scale: left.scale + precision
  }, right.coefficient);
}

function absoluteDifference(left: ExactDecimal, right: ExactDecimal): ExactDecimal {
  const scale = Math.max(left.scale, right.scale);
  const difference = left.coefficient * powerOfTen(scale - left.scale)
    - right.coefficient * powerOfTen(scale - right.scale);
  return normalizeDecimal({ coefficient: difference < 0n ? -difference : difference, scale });
}

function compareDecimals(left: ExactDecimal, right: ExactDecimal): number {
  const scale = Math.max(left.scale, right.scale);
  const leftCoefficient = left.coefficient * powerOfTen(scale - left.scale);
  const rightCoefficient = right.coefficient * powerOfTen(scale - right.scale);
  return leftCoefficient < rightCoefficient ? -1 : leftCoefficient > rightCoefficient ? 1 : 0;
}

/** Shown to the user in Telegram, so it says what to do rather than what failed. */
export const NO_AVAILABLE_BALANCE_MESSAGE =
  'The account has no available balance for a new trade (0 USDT free). '
  + 'Transfer USDT to its Unified Trading account (not Funding), or wait for open positions to close.';

function requireAvailableBalance(available: string): ExactDecimal {
  const balance = parseNonNegativeDecimal(available, 'Available balance');
  if (balance.coefficient === 0n) throw new Error(NO_AVAILABLE_BALANCE_MESSAGE);
  return balance;
}

function parsePositiveDecimal(value: string, name: string): ExactDecimal {
  const decimal = parseNonNegativeDecimal(value, name);
  if (decimal.coefficient === 0n) throw new Error(`${name} must be a positive number`);
  return decimal;
}

function parseNonNegativeDecimal(value: string, name: string): ExactDecimal {
  const match = /^\+?(\d+)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(value.trim());
  if (match === null) throw new Error(`${name} must be a positive number`);
  const fraction = match[2] ?? '';
  const exponent = Number(match[3] ?? '0');
  if (!Number.isInteger(exponent) || Math.abs(exponent) > 100 || fraction.length > 100) {
    throw new Error(`${name} must be a positive number`);
  }
  let coefficient = BigInt(`${match[1]}${fraction}`);
  let scale = fraction.length - exponent;
  if (scale < 0) {
    coefficient *= powerOfTen(-scale);
    scale = 0;
  }
  return normalizeDecimal({ coefficient, scale });
}

function normalizeDecimal(decimal: ExactDecimal, divisor = 1n): ExactDecimal {
  let coefficient = decimal.coefficient / divisor;
  let { scale } = decimal;
  while (scale > 0 && coefficient % 10n === 0n) {
    coefficient /= 10n;
    scale -= 1;
  }
  return { coefficient, scale };
}

function formatDecimal(decimal: ExactDecimal): string {
  const normalized = normalizeDecimal(decimal);
  if (normalized.scale === 0) return normalized.coefficient.toString();
  const digits = normalized.coefficient.toString().padStart(normalized.scale + 1, '0');
  return `${digits.slice(0, -normalized.scale)}.${digits.slice(-normalized.scale)}`;
}

function powerOfTen(exponent: number): bigint {
  return 10n ** BigInt(exponent);
}

import type { CostCurrency, WidgetConfig } from '../config/schema.js';
import { pickThresholdColor } from './helpers.js';

/** Default USD → CNY conversion rate used when `currency: 'CNY'` has no custom `exchangeRate`. */
export const DEFAULT_CNY_EXCHANGE_RATE = 7.2;

/** Default warning/danger monetary thresholds (in USD, scaled by currency multiplier when unset). */
export const DEFAULT_SESSION_COST_WARN_USD = 5;
export const DEFAULT_SESSION_COST_DANGER_USD = 20;
export const DEFAULT_PROJECT_COST_WARN_USD = 25;
export const DEFAULT_PROJECT_COST_DANGER_USD = 100;
export const DEFAULT_COST_RATE_WARN_USD = 5;
export const DEFAULT_COST_RATE_DANGER_USD = 20;

export interface ResolvedCostCurrency {
  /** Active display currency code (e.g. `'USD'`, `'CNY'`, or payload ISO code). */
  currency: string;
  /** Prefix symbol for display (`'$'`, `'¥'`, `'€'`, `'£'`). */
  symbol: string;
  /** Multiplicative factor applied to the raw telemetry amount to produce the display amount. */
  multiplier: number;
}

/**
 * Map an ISO 4217 currency code to its compact display symbol.
 */
export function currencyToSymbol(currency: string | undefined): string {
  switch (currency?.trim().toUpperCase()) {
    case 'EUR':
      return '€';
    case 'GBP':
      return '£';
    case 'JPY':
    case 'CNY':
    case 'RMB':
      return '¥';
    default:
      return '$';
  }
}

function resolveValidExchangeRate(rate: number | undefined): number | undefined {
  return typeof rate === 'number' && Number.isFinite(rate) && rate > 0 ? rate : undefined;
}

/** Uppercase ISO code, with the informal `RMB` mapped to `CNY`. Defaults to `USD`. */
function normalizeCurrency(currency: string | undefined): string {
  const code = currency?.trim().toUpperCase() || 'USD';
  return code === 'RMB' ? 'CNY' : code;
}

/**
 * Resolve display currency symbol and numeric conversion multiplier for cost widgets.
 *
 * `widgetConfig.exchangeRate` is the USD → CNY rate (default `DEFAULT_CNY_EXCHANGE_RATE`), so only
 * those two currencies can be converted into each other. Setting it to `1` switches the symbol
 * without scaling. Amounts keep the payload's `sourceCurrency` (default `'USD'`) when
 * `widgetConfig.currency` is omitted or already matches, and when the payload uses any other
 * currency (e.g. `'EUR'`), because relabeling those would show a wrong amount.
 */
export function resolveCostCurrency(
  widgetConfig: Pick<WidgetConfig, 'currency' | 'exchangeRate'>,
  sourceCurrency?: string,
): ResolvedCostCurrency {
  const source = normalizeCurrency(sourceCurrency);
  const target: CostCurrency | undefined = widgetConfig.currency;
  const rate = resolveValidExchangeRate(widgetConfig.exchangeRate) ?? DEFAULT_CNY_EXCHANGE_RATE;

  if (source === 'USD' && target === 'CNY') {
    return { currency: 'CNY', symbol: currencyToSymbol('CNY'), multiplier: rate };
  }
  if (source === 'CNY' && target === 'USD') {
    return { currency: 'USD', symbol: currencyToSymbol('USD'), multiplier: 1 / rate };
  }
  return { currency: source, symbol: currencyToSymbol(source), multiplier: 1 };
}

/**
 * Choose semantic foreground color (`normalColor` -> `'warn'` -> `'danger'`) for a cost amount
 * in the widget's active display currency, matching `rate-limit-5h` and `rate-limit-weekly`.
 *
 * - When neither `warnAt` nor `dangerAt` is configured, applies currency-scaled defaults
 *   (`defaults.warnUsd * multiplier` / `defaults.dangerUsd * multiplier`).
 * - When only one of `warnAt` or `dangerAt` is explicitly set, only that configured threshold
 *   is evaluated (avoiding a surprise default threshold in the opposite tier).
 * - When both are set, evaluates both in the widget's configured currency (`dangerAt` wins on tie).
 */
export function resolveCostThresholdColor(
  displayAmount: number,
  widgetConfig: Pick<WidgetConfig, 'warnAt' | 'dangerAt'>,
  defaults: { warnUsd: number; dangerUsd: number; multiplier: number },
  normalColor = 'widgets.cost',
): string {
  const hasWarn = typeof widgetConfig.warnAt === 'number' && Number.isFinite(widgetConfig.warnAt);
  const hasDanger =
    typeof widgetConfig.dangerAt === 'number' && Number.isFinite(widgetConfig.dangerAt);

  let warnAt: number;
  let dangerAt: number;
  if (!hasWarn && !hasDanger) {
    warnAt = defaults.warnUsd * defaults.multiplier;
    dangerAt = defaults.dangerUsd * defaults.multiplier;
  } else {
    warnAt = hasWarn ? widgetConfig.warnAt! : Number.POSITIVE_INFINITY;
    dangerAt = hasDanger ? widgetConfig.dangerAt! : Number.POSITIVE_INFINITY;
  }

  return pickThresholdColor(displayAmount, warnAt, dangerAt, normalColor);
}

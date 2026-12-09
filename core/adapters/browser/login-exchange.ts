import type { LoginSubmission } from './collect-dom.ts';

export type AsyncReturn = Extract<LoginSubmission, { type: 'login-async-return' }>;

export type LoginExchange = {
  id: string;
  loaderId: string;
  url: string;
  timestamp: number;
  wallTime: number;
  previousPostAt?: number;
  deadline: number;
  failed: boolean;
  responseAt?: number;
  finishedAt?: number;
};

function exchangeStatus(
  exchange: LoginExchange,
  form: AsyncReturn,
  documentRequestedAt: number,
  beforeReturn: boolean,
): 'pending' | 'matched' | 'refused' {
  // The isolated world clock is rounded. CDP provides both clock bases for the POST.
  const roundingMs = 1;
  const earliest = form.dispatchStart - roundingMs;
  if (
    exchange.failed ||
    exchange.loaderId !== form.sourceLoaderId ||
    exchange.url !== form.url ||
    !Number.isFinite(exchange.wallTime) ||
    !Number.isFinite(exchange.timestamp) ||
    !Number.isFinite(documentRequestedAt) ||
    exchange.wallTime < earliest ||
    exchange.wallTime > form.dispatchEnd + roundingMs ||
    (exchange.previousPostAt !== undefined && exchange.previousPostAt >= earliest)
  )
    return 'refused';
  if (exchange.responseAt === undefined) return 'pending';
  const responseWallTime = exchange.wallTime + (exchange.responseAt - exchange.timestamp) * 1000;
  if (
    exchange.timestamp > exchange.responseAt ||
    exchange.responseAt >= documentRequestedAt ||
    responseWallTime > form.returnStart + (beforeReturn ? roundingMs : -roundingMs)
  )
    return 'refused';
  if (exchange.finishedAt === undefined) return 'pending';
  // The response notification can arrive after loadingFinished for the same request.
  return exchange.finishedAt >= exchange.timestamp && exchange.finishedAt <= documentRequestedAt
    ? 'matched'
    : 'refused';
}

export declare const loginExchangeStatus: typeof exchangeStatus;
declare const exports: { loginExchangeStatus: typeof exchangeStatus };
exports.loginExchangeStatus = exchangeStatus;

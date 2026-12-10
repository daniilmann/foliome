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
  refused?: (reason: 'exchange-mismatch' | 'exchange-ambiguous-post' | 'exchange-order') => void,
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
    exchange.wallTime > form.dispatchEnd + roundingMs
  ) {
    refused?.('exchange-mismatch');
    return 'refused';
  }
  if (exchange.previousPostAt !== undefined && exchange.previousPostAt >= earliest) {
    refused?.('exchange-ambiguous-post');
    return 'refused';
  }
  if (exchange.responseAt === undefined) return 'pending';
  const responseWallTime = exchange.wallTime + (exchange.responseAt - exchange.timestamp) * 1000;
  if (
    exchange.timestamp > exchange.responseAt ||
    exchange.responseAt >= documentRequestedAt ||
    responseWallTime > form.returnStart + (beforeReturn ? roundingMs : -roundingMs)
  ) {
    refused?.('exchange-order');
    return 'refused';
  }
  if (exchange.finishedAt === undefined) return 'pending';
  // The response notification can arrive after loadingFinished for the same request.
  if (exchange.finishedAt >= exchange.timestamp && exchange.finishedAt <= documentRequestedAt)
    return 'matched';
  refused?.('exchange-order');
  return 'refused';
}

export declare const loginExchangeStatus: typeof exchangeStatus;
declare const exports: { loginExchangeStatus: typeof exchangeStatus };
exports.loginExchangeStatus = exchangeStatus;

import type { GatewayName, PaymentGatewayProvider } from '@nudgely/core/ports';
import { cashfreeProvider } from './cashfree';
import { payuProvider } from './payu';
import { razorpayProvider } from './razorpay';

/** The brand's chosen gateway adapter (Razorpay, Cashfree or PayU). */
export function paymentGatewayFor(name: GatewayName): PaymentGatewayProvider {
  if (name === 'cashfree') return cashfreeProvider();
  if (name === 'payu') return payuProvider();
  return razorpayProvider();
}

/** Every gateway adapter, for the worker pass (links from any brand's gateway). */
export function paymentGateways(): Record<GatewayName, PaymentGatewayProvider> {
  return {
    razorpay: razorpayProvider(),
    cashfree: cashfreeProvider(),
    payu: payuProvider(),
  };
}

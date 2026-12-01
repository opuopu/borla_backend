import config from 'app/config';

// E2E-7: wording and links of the pages Hubtel sends the customer to after
// the hosted checkout (`returnUrl` / `cancellationUrl`). Pure helpers; the
// controller reads the stored transaction status and renders
// `public/ejs/paymentReturn.ejs`.

export type ReturnTone = 'ok' | 'wait' | 'bad';
export type ReturnPageKind = 'booking' | 'wallet';
export type ReturnOutcome = 'returned' | 'cancelled';

/**
 * The URLs Hubtel sends the customer to after the hosted checkout. The same
 * pair goes to Hubtel and to the app (`returnUrls` in the initiate answer),
 * so the app's WebView closes on exactly the URLs Hubtel will open.
 */
export const checkoutReturnUrls = (kind: ReturnPageKind) => {
  const base = String(config.server_url ?? '').replace(/\/+$/, '');
  const path = kind === 'wallet' ? 'wallet' : 'booking';
  return { success: `${base}/${path}/success`, failed: `${base}/${path}/failed` };
};

/** Checkout id from the query, or '' when it is not a plain id. */
export const safeCheckoutId = (value: unknown): string => {
  const id = typeof value === 'string' ? value.trim() : '';
  return /^[A-Za-z0-9-]{1,64}$/.test(id) ? id : '';
};

/** Link that opens the app again (`APP_DEEP_LINK_SCHEME`, default `borlaborla`). */
export const appReturnLink = (
  scheme: string | undefined = config.app_deep_link_scheme,
): string => {
  const value = String(scheme || 'borlaborla').trim();
  return /^[a-z][a-z0-9+.-]{1,30}$/i.test(value) ? `${value}://` : '';
};

/**
 * Wording of the return page. Only the stored transaction status can say
 * "received": the URL the browser arrived on is never proof of payment.
 */
export const returnPageCopy = (
  kind: ReturnPageKind,
  outcome: ReturnOutcome,
  storedStatus: string | null,
): { title: string; heading: string; body: string; tone: ReturnTone } => {
  const what = kind === 'wallet' ? 'top-up' : 'payment';
  if (storedStatus === 'success') {
    return {
      title: 'Payment received',
      heading: kind === 'wallet' ? 'Top-up received' : 'Payment received',
      body: `Thank you. Your ${what} is confirmed.`,
      tone: 'ok',
    };
  }
  if (outcome === 'cancelled' || storedStatus === 'failed') {
    return {
      title: 'Payment not completed',
      heading: 'Payment not completed',
      body: `Your ${what} was cancelled or did not go through. Nothing was confirmed. Go back to the app to try again.`,
      tone: 'bad',
    };
  }
  return {
    title: 'Confirming payment',
    heading: 'We are confirming your payment',
    body: `This usually takes a few seconds. Go back to the app to see the result of your ${what}.`,
    tone: 'wait',
  };
};

/** Plain error page for browser requests: no error text, no stack. */
export const plainErrorPage = (requestId: string | undefined): string => {
  const reference =
    requestId && /^[A-Za-z0-9-]{1,64}$/.test(requestId)
      ? `<p style="color:#5b6b62;font-size:13px">Reference: ${requestId}</p>`
      : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Borla Borla</title></head><body style="font-family:system-ui,sans-serif;margin:0;padding:48px 16px;text-align:center;color:#16241c;background:#f4f7f4"><h1 style="font-size:22px">Something went wrong</h1><p style="color:#5b6b62">Please go back to the Borla Borla app and try again.</p>${reference}</body></html>`;
};

import { formatKenyanPhone } from "./money";

interface DarajaTokenCache {
  token: string;
  expiresAt: number;
}

let tokenCache: DarajaTokenCache | null = null;

export function getDarajaConfig() {
  // trim(): a stray space or newline pasted into the hosting dashboard silently breaks authentication.
  const consumerKey = process.env.DARAJA_CONSUMER_KEY?.trim();
  const consumerSecret = process.env.DARAJA_CONSUMER_SECRET?.trim();
  const shortcode = process.env.DARAJA_SHORTCODE?.trim();
  const passkey = process.env.DARAJA_PASSKEY?.trim();
  const callbackUrl = process.env.DARAJA_CALLBACK_URL?.trim();
  const environment = (process.env.DARAJA_ENVIRONMENT || "sandbox").trim().toLowerCase();

  const isConfigured = Boolean(consumerKey && consumerSecret && shortcode && passkey && callbackUrl);

  const baseUrl = environment === "production"
    ? "https://api.safaricom.co.ke"
    : "https://sandbox.safaricom.co.ke";

  return {
    consumerKey,
    consumerSecret,
    shortcode,
    passkey,
    callbackUrl,
    environment,
    baseUrl,
    isConfigured
  };
}

/** Names (never values) of the Daraja settings that are missing on this server. */
export function getMissingDarajaVars(): string[] {
  const required: Record<string, string | undefined> = {
    DARAJA_CONSUMER_KEY: process.env.DARAJA_CONSUMER_KEY,
    DARAJA_CONSUMER_SECRET: process.env.DARAJA_CONSUMER_SECRET,
    DARAJA_SHORTCODE: process.env.DARAJA_SHORTCODE,
    DARAJA_PASSKEY: process.env.DARAJA_PASSKEY,
    DARAJA_CALLBACK_URL: process.env.DARAJA_CALLBACK_URL
  };
  return Object.keys(required).filter((name) => !required[name]?.trim());
}

/** Daraja timestamps are Nairobi time (EAT), regardless of where the server runs (Vercel runs in UTC). */
export function generateDarajaTimestamp(): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date());
  const get = (type: string) => parts.find((p) => p.type === type)?.value || "00";
  return `${get("year")}${get("month")}${get("day")}${get("hour")}${get("minute")}${get("second")}`;
}

export function generateDarajaPassword(shortcode: string, passkey: string, timestamp: string): string {
  return Buffer.from(`${shortcode}${passkey}${timestamp}`).toString("base64");
}

export async function getDarajaAccessToken(): Promise<string> {
  const config = getDarajaConfig();
  if (!config.isConfigured) {
    throw new Error("Daraja is not configured. Missing credentials in server environment.");
  }

  const now = Date.now();
  if (tokenCache && tokenCache.expiresAt > now + 60000) {
    return tokenCache.token;
  }

  const auth = Buffer.from(`${config.consumerKey}:${config.consumerSecret}`).toString("base64");
  const res = await fetch(`${config.baseUrl}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${auth}` },
    cache: "no-store"
  });

  if (!res.ok) {
    const errorText = await res.text();
    console.error("[Daraja] OAuth failed", { status: res.status, body: errorText.slice(0, 300), baseUrl: config.baseUrl });
    throw new Error(
      `Safaricom rejected the consumer key/secret (HTTP ${res.status}). Check DARAJA_CONSUMER_KEY, DARAJA_CONSUMER_SECRET and DARAJA_ENVIRONMENT (${config.environment}).`
    );
  }

  const data = await res.json();
  const expiresIn = Number(data.expires_in) || 3599;
  tokenCache = {
    token: data.access_token,
    expiresAt: now + expiresIn * 1000
  };

  return data.access_token;
}

export type DarajaBusinessType = "paybill" | "till";

export interface InitiateSTKPushParams {
  phone: string;
  amount: number;
  orderNumber: string;
  description?: string;
  businessType?: DarajaBusinessType;
}

export interface STKPushResult {
  success: boolean;
  checkoutRequestId?: string;
  merchantRequestId?: string;
  responseDescription?: string;
  customerMessage?: string;
  error?: string;
}

export async function initiateSTKPush(params: InitiateSTKPushParams): Promise<STKPushResult> {
  const config = getDarajaConfig();
  if (!config.isConfigured) {
    return {
      success: false,
      error: "Daraja credentials are not configured on the server."
    };
  }

  const businessType = params.businessType || "paybill";

  if (!/^https:\/\//i.test(config.callbackUrl || "") || /localhost|127\.0\.0\.1/i.test(config.callbackUrl || "")) {
    return {
      success: false,
      error: "DARAJA_CALLBACK_URL must be a public https address (for example https://your-site.vercel.app/api/payments/mpesa/callback). Safaricom rejects localhost and http addresses."
    };
  }

  try {
    const accessToken = await getDarajaAccessToken();
    const timestamp = generateDarajaTimestamp();
    const password = generateDarajaPassword(config.shortcode!, config.passkey!, timestamp);
    const formattedPhone = formatKenyanPhone(params.phone);

    const isTill = businessType === "till";
    const transactionType = isTill ? "CustomerBuyGoodsOnline" : "CustomerPayBillOnline";

    const payload: Record<string, any> = {
      BusinessShortCode: config.shortcode,
      Password: password,
      Timestamp: timestamp,
      TransactionType: transactionType,
      Amount: Math.round(params.amount),
      PartyA: formattedPhone,
      PartyB: config.shortcode,
      PhoneNumber: formattedPhone,
      CallBackURL: config.callbackUrl,
      TransactionDesc: (params.description || "AYOTD Food Order").slice(0, 32)
    };

    if (!isTill) {
      // AccountReference is required for Paybill, not used for Till/Buy Goods
      payload.AccountReference = params.orderNumber.slice(0, 12);
    }

    const res = await fetch(`${config.baseUrl}/mpesa/stkpush/v1/processrequest`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(payload)
    });

    const rawBody = await res.text();
    let data: any = {};
    try {
      data = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      data = {};
    }

    if (!res.ok || String(data.ResponseCode) !== "0") {
      // Full detail goes to the server log (Vercel > Logs) so the real reason is never hidden.
      console.error("[Daraja] STK push rejected", {
        httpStatus: res.status,
        environment: config.environment,
        body: rawBody.slice(0, 500)
      });
      const reason =
        data.errorMessage ||
        data.ResponseDescription ||
        (res.status >= 500
          ? "Safaricom is not responding right now (their sandbox is often slow or down). Please try again in a minute."
          : "Safaricom STK Push failed to initiate.");
      return {
        success: false,
        error: data.errorCode ? `${reason} (code ${data.errorCode})` : reason
      };
    }

    return {
      success: true,
      checkoutRequestId: data.CheckoutRequestID,
      merchantRequestId: data.MerchantRequestID,
      responseDescription: data.ResponseDescription,
      customerMessage: data.CustomerMessage
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to initiate M-Pesa payment prompt."
    };
  }
}

export function parseDarajaCallback(payload: any) {
  const callback = payload?.Body?.stkCallback;
  if (!callback) return null;

  const checkoutRequestId = callback.CheckoutRequestID;
  const merchantRequestId = callback.MerchantRequestID;
  const resultCode = Number(callback.ResultCode);
  const resultDesc = callback.ResultDesc || "";
  const isSuccess = resultCode === 0;

  const items = callback.CallbackMetadata?.Item || [];
  const getMeta = (name: string) => items.find((x: any) => x.Name === name)?.Value;

  const amount = getMeta("Amount") ? Number(getMeta("Amount")) : null;
  const mpesaReceiptNumber = getMeta("MpesaReceiptNumber") ? String(getMeta("MpesaReceiptNumber")) : null;
  const transactionDate = getMeta("TransactionDate") ? String(getMeta("TransactionDate")) : null;
  const phoneNumber = getMeta("PhoneNumber") ? String(getMeta("PhoneNumber")) : null;

  return {
    checkoutRequestId,
    merchantRequestId,
    resultCode,
    resultDesc,
    isSuccess,
    amount,
    mpesaReceiptNumber,
    transactionDate,
    phoneNumber
  };
}


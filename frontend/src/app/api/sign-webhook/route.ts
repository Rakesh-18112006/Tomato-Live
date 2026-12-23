import crypto from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';

const BACKEND_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';

/**
 * Server-side demo helper that signs and forwards a mock payment webhook
 * using HMAC-SHA256 without exposing the webhook secret to the browser.
 */
export async function POST(req: NextRequest) {
  const { orderId, amount } = (await req.json()) as { orderId: string; amount: number };
  const payload = JSON.stringify({
    id: `evt_ui_${crypto.randomBytes(6).toString('hex')}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
  });

  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${payload}`).digest('hex');

  const res = await fetch(`${BACKEND_URL}/api/payments/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature': `t=${t},v1=${v1}`,
    },
    body: payload,
  });

  const data = await res.json();
  return NextResponse.json(data, { status: res.status });
}

/**
 * Newsletter signups → Kelly's inbox.
 *
 * The homepage "Stay in the Loop" form only collects an email address. It still
 * posts to the Netlify `newsletter` form as a backup record, but Netlify's spam
 * filter tends to quarantine email-only submissions and nothing notified anyone,
 * so signups were effectively going nowhere. This function emails each new
 * subscriber straight to Kelly using the same Gmail transport as lead-submit,
 * and logs every signup to the `newsletter` blob store so none can be lost.
 *
 * Recipient can be changed without a deploy: NEWSLETTER_NOTIFY_EMAIL
 * (comma-separated list allowed).
 */
import { getStore } from '@netlify/blobs';
import nodemailer from 'nodemailer';
import { z } from 'zod';

const DEFAULT_NOTIFY = 'kellymarinerealtor@gmail.com';

const SignupSchema = z.object({
  email: z.string().trim().max(200).email(),
  sourceUrl: z.string().max(500).optional(),
  honeypot: z.string().optional()
});

const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 10 * 60 * 1000;

async function hashIp(ip: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`soai-nl:${ip}`));
  return Array.from(new Uint8Array(digest)).slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function isRateLimited(ip: string): Promise<boolean> {
  try {
    const store = getStore('newsletter-ratelimit');
    const key = await hashIp(ip);
    const now = Date.now();
    const recent = (((await store.get(key, { type: 'json' })) as number[] | null) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
    if (recent.length >= RATE_LIMIT) return true;
    recent.push(now);
    await store.setJSON(key, recent);
    return false;
  } catch (err) {
    console.warn('[newsletter] rate limit check failed, allowing through', err);
    return false;
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });

export default async (req: Request): Promise<Response> => {
  if (req.method !== 'POST') return json(405, { ok: false, error: 'Method not allowed' });

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return json(400, { ok: false, error: 'Malformed JSON body' });
  }
  const parsed = SignupSchema.safeParse(raw);
  if (!parsed.success) return json(400, { ok: false, error: 'Please enter a valid email address.' });
  const { email, sourceUrl, honeypot } = parsed.data;

  if (honeypot && honeypot.trim() !== '') return json(200, { ok: true }); // bot: accept and drop

  const ip = req.headers.get('x-nf-client-connection-ip') ?? req.headers.get('x-forwarded-for')?.split(',')[0].trim() ?? 'unknown';
  if (await isRateLimited(ip)) return json(429, { ok: false, error: 'Too many attempts. Please try again shortly.' });

  const id = crypto.randomUUID();
  const record = {
    id,
    email,
    receivedAt: new Date().toISOString(),
    sourceUrl: sourceUrl ?? null,
    delivery: { status: 'pending' as string, error: null as string | null }
  };
  const store = (() => { try { return getStore('newsletter'); } catch { return null; } })();
  const persist = async () => { try { await store?.setJSON(id, record); } catch (err) { console.error('[newsletter] persist failed', err); } };
  await persist();

  const gmailUser = process.env.GMAIL_USER || 'rzs1221a@gmail.com';
  const gmailPass = (process.env.GMAIL_APP_PASSWORD ?? '').replace(/\s+/g, '');
  const to = (process.env.NEWSLETTER_NOTIFY_EMAIL || DEFAULT_NOTIFY).split(',').map((s) => s.trim()).filter(Boolean);
  if (!gmailPass || !to.length) {
    record.delivery = { status: 'not_configured', error: 'GMAIL_APP_PASSWORD or NEWSLETTER_NOTIFY_EMAIL missing' };
    await persist();
    console.error(`[newsletter] ${id} not delivered: ${record.delivery.error}`);
    // The signup is logged; the visitor did nothing wrong, so don't fail them.
    return json(200, { ok: true });
  }

  try {
    await nodemailer
      .createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: gmailUser, pass: gmailPass } })
      .sendMail({
        from: `"soldonameliaisland.com" <${gmailUser}>`,
        to,
        replyTo: email,
        subject: `New newsletter subscriber: ${email}`,
        text:
          `${email} just signed up for your newsletter on soldonameliaisland.com.\n\n` +
          `Add them to your newsletter list. Hitting Reply on this email goes straight to them.\n\n` +
          `Signed up: ${new Date(record.receivedAt).toLocaleString('en-US', { timeZone: 'America/New_York' })} ET\n` +
          `Page: ${sourceUrl ?? 'https://soldonameliaisland.com/'}`
      });
    record.delivery.status = 'sent';
    await persist();
    return json(200, { ok: true });
  } catch (err) {
    record.delivery = { status: 'failed', error: err instanceof Error ? err.message : String(err) };
    await persist();
    console.error(`[newsletter] ${id} send failed`, err);
    return json(200, { ok: true }); // logged in the blob store; don't punish the visitor for a mail hiccup
  }
};

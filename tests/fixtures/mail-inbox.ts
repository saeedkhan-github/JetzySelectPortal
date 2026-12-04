import { expect } from '@playwright/test';

// Throwaway inbox on mail.tm (free, no API key), so the E2E specs can read the codes Jetzy emails:
// the sign-in code for a new user and the Forgot Password code. Docs: https://docs.mail.tm
const API = 'https://api.mail.tm';

export type Inbox = {
  address: string;
  /** Waits for a not-yet-read email whose subject matches and returns its 6-digit code. */
  waitForCode: (subject: RegExp) => Promise<string>;
  delete: () => Promise<void>;
};

async function call<T>(path: string, init: RequestInit & { token?: string } = {}): Promise<T> {
  const { token, ...rest } = init;
  const send = () => fetch(API + path, {
    ...rest,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  let res = await send();
  // mail.tm rate-limits per IP (429), which parallel workers hit when they create inboxes together.
  // Back off and retry rather than fail the test before it has touched staging.
  for (let attempt = 1; res.status === 429 && attempt <= 8; attempt++) {
    const retryAfter = Number(res.headers.get('retry-after')) || 0;
    await new Promise((r) => setTimeout(r, Math.max(retryAfter * 1_000, attempt * 2_000 + Math.random() * 1_000)));
    res = await send();
  }
  if (!res.ok) throw new Error(`mail.tm ${rest.method ?? 'GET'} ${path} -> ${res.status} ${await res.text()}`);
  return (res.status === 204 ? undefined : await res.json()) as T;
}

type Message = { id: string; subject: string; text?: string; html?: string[] };

export async function createInbox(localPart: string): Promise<Inbox> {
  const domains = await call<{ 'hydra:member': { domain: string }[] }>('/domains');
  const password = `Pw-${localPart}`;
  // mail.tm normalizes the address (e.g. drops dots), so log in with the address it returns.
  const account = await call<{ id: string; address: string }>('/accounts', {
    method: 'POST',
    body: JSON.stringify({ address: `${localPart}@${domains['hydra:member'][0].domain}`, password }),
  });
  const address = account.address;
  const { token } = await call<{ token: string }>('/token', { method: 'POST', body: JSON.stringify({ address, password }) });

  const readIds = new Set<string>();
  return {
    address,
    async waitForCode(subject) {
      let code = '';
      // Email delivery is asynchronous (SendGrid -> mail.tm), so poll the inbox until the code arrives.
      await expect.poll(async () => {
        const list = await call<{ 'hydra:member': Message[] }>('/messages', { token });
        // Skip emails already used, so a second code with the same subject isn't mistaken for the first.
        const msg = list['hydra:member'].find((m) => subject.test(m.subject) && !readIds.has(m.id));
        if (!msg) return '';
        const full = await call<Message>(`/messages/${msg.id}`, { token });
        // The body is full of SendGrid tracking URLs that can hold 6-digit runs, so drop them and take the number
        // printed just before "(This code expires", as both the sign-in and Forgot Password emails do.
        const text = (full.text ?? '').replace(/https?:\/\/\S+/g, ' ');
        code = text.match(/\b(\d{6})\s*\(This code expires/i)?.[1] ?? '';
        if (code) readIds.add(msg.id);
        return code;
      }, { message: `email matching ${subject} for ${address}`, timeout: 90_000, intervals: [2_000, 3_000, 5_000] })
        .toMatch(/^\d{6}$/);
      return code;
    },
    async delete() {
      await call(`/accounts/${account.id}`, { method: 'DELETE', token }).catch(() => {});
    },
  };
}

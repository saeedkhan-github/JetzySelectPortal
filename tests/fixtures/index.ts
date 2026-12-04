import { test as base, expect, type Browser, type Page } from '@playwright/test';
import card from './test-card.json';
import { createInbox, type Inbox } from './mail-inbox';

// Stripe test card (test mode only) plus per-run random expiry and cardholder name.
type TestCard = { number: string; cvc: string; expiry: string; name: string };
// A brand-new user with a readable inbox for the emailed codes. `password` is only usable after setPassword().
type NewUser = { email: string; password: string; inbox: Inbox };

const FIRST_NAMES = ['Alex', 'Sam', 'Jordan', 'Taylor', 'Morgan', 'Riley'];
const LAST_NAMES = ['Smith', 'Lee', 'Garcia', 'Khan', 'Brown', 'Nguyen'];
const pick = <T>(items: T[]) => items[Math.floor(Math.random() * items.length)];

function randomFutureExpiry() {
  const month = String(1 + Math.floor(Math.random() * 12)).padStart(2, '0');
  const year = String((new Date().getFullYear() + 1 + Math.floor(Math.random() * 5)) % 100).padStart(2, '0');
  return `${month} / ${year}`;
}

export const test = base.extend<{ testCard: TestCard; newUser: NewUser }>({
  testCard: async ({}, use) => {
    await use({ ...card, expiry: randomFutureExpiry(), name: `${pick(FIRST_NAMES)} ${pick(LAST_NAMES)}` });
  },
  newUser: async ({}, use) => {
    const id = `${Date.now()}${Math.floor(Math.random() * 1000)}`;
    const inbox = await createInbox(`qae2e${id}`);
    await use({ email: inbox.address, password: `Qa!${id}Aa`, inbox });
    await inbox.delete();
  },
});

// Plan card = innermost div holding its title and its action button (whose label changes after purchase).
export function planCard(page: Page, title: string) {
  return page.locator('div')
    .filter({ has: page.getByText(title, { exact: true }) })
    .filter({ has: page.getByRole('button', { name: /Start 1-month free trial|Current Plan|Upgrade|Not Available|Included with Concierge/ }) })
    .last();
}

// Fills the auth form's fields, refilling until they stick: the form can reset while the auth page is still loading.
async function fillAuthFields(page: Page, fields: [label: string, value: string][]) {
  await page.waitForLoadState('networkidle');
  await expect(async () => {
    for (const [label, value] of fields) await page.getByRole('textbox', { name: label, exact: true }).fill(value);
    for (const [label, value] of fields) {
      await expect(page.getByRole('textbox', { name: label, exact: true })).toHaveValue(value, { timeout: 1_000 });
    }
  }).toPass({ timeout: 15_000 });
}

// New users only: create the account with the emailed sign-in code. The password form can't do this:
// it answers "No account found with this email address" for an email that isn't registered yet.
export async function signUp(page: Page, newUser: NewUser) {
  await expect(page).toHaveURL(/\/auth/);
  await fillAuthFields(page, [['Enter your email address', newUser.email]]);
  await page.getByRole('button', { name: 'Send code' }).click();

  const codeInput = page.getByRole('textbox', { name: '123456' });
  await expect(codeInput).toBeVisible({ timeout: 30_000 });
  await codeInput.fill(await newUser.inbox.waitForCode(/sign-in code/i));
  await page.getByRole('button', { name: 'Verify & continue' }).click();
}

// An account created with the code has no password. Give it user.password through Forgot Password, whose code
// arrives in the user's inbox. Runs in its own browser context, so the caller's session is untouched.
export async function setPassword(browser: Browser, user: NewUser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto('/auth');
  await page.getByRole('button', { name: 'Prefer to sign in with a password?' }).click();
  await page.getByText('Forgot Password?', { exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Forgot Password' })).toBeVisible();
  await fillAuthFields(page, [['Enter your email address', user.email]]);
  await page.getByRole('button', { name: 'Send Code', exact: true }).click();

  const codeInput = page.getByRole('textbox', { name: '6-digit code' });
  await expect(codeInput).toBeVisible({ timeout: 30_000 });
  await codeInput.fill(await user.inbox.waitForCode(/Forget Password Verification/i));
  await page.getByRole('button', { name: 'Verify Code' }).click();

  await expect(page.getByRole('heading', { name: 'Set a new password' })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('textbox', { name: 'New password', exact: true }).fill(user.password);
  await page.getByRole('textbox', { name: 'Confirm new password', exact: true }).fill(user.password);
  await page.getByRole('button', { name: 'Update Password' }).click();
  // A successful reset signs the user in and lands on the plans page.
  await expect(page).toHaveURL(/\/app(\?.*)?$/, { timeout: 30_000 });
  await context.close();
}

// Created users (with a password, see setPassword) log in with the password form, which sits behind
// "Prefer to sign in with a password?" now that the auth page opens on the email-code form.
export async function signIn(page: Page, user: NewUser) {
  await expect(page).toHaveURL(/\/auth/);
  await page.waitForLoadState('networkidle');
  await page.getByRole('button', { name: 'Prefer to sign in with a password?' }).click();
  await fillAuthFields(page, [['Registered Email', user.email], ['Enter Password', user.password]]);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
}

// Pays on Stripe checkout, then returns to the plans page.
export async function payWithTestCard(page: Page, testCard: TestCard) {
  // Wait for the URL only ('commit'): Stripe's telemetry requests can hold back the load event for
  // a minute on a slow network. The visibility check below waits for the form itself.
  await page.waitForURL(/checkout\.stripe\.com/, { timeout: 60_000, waitUntil: 'commit' });
  // The whole payment form (method list, card fields, pay button) now lives in a Stripe Elements iframe.
  const form = page.locator('iframe[title="Secure embedded form frame"]').contentFrame();
  const cardNumber = form.locator('#payment-numberInput');
  // Payment methods are an accordion; with more than one method (e.g. a US visitor on CI) the card
  // fields stay collapsed until "Card" is clicked. With card as the only method it's already open.
  const cardOption = form.locator('[data-value="card"]');
  await expect(cardOption.or(cardNumber).first()).toBeVisible({ timeout: 60_000 });
  if (!(await cardNumber.isVisible())) await cardOption.click();
  await cardNumber.fill(testCard.number);
  await form.locator('#payment-expiryInput').fill(testCard.expiry);
  await form.locator('#payment-cvcInput').fill(testCard.cvc);
  await form.locator('#payment-nameInput').fill(testCard.name);
  // Checkout defaults the country from the visitor's IP (US on GitHub runners, which adds a required ZIP),
  // so pin it to keep the form identical locally and on CI.
  await form.locator('#payment-countryInput').selectOption('US');
  await form.getByRole('textbox', { name: /ZIP/ }).fill('10001');
  // "Save my information for faster checkout" (Link) makes a phone number required; opt out.
  const saveWithLink = form.getByRole('checkbox', { name: /Save my information/ });
  if (await saveWithLink.isVisible() && await saveWithLink.isChecked()) await saveWithLink.uncheck();
  await form.getByTestId('payment-form-submit-button').click();

  await expect(page.getByRole('heading', { name: 'Welcome to Jetzy' })).toBeVisible({ timeout: 90_000 });
  await page.getByRole('link', { name: 'Back to plans' }).click();
  // Leave /app/payments/confirm before callers assert on plan cards (Firefox can take >5s here).
  await expect(page).toHaveURL(/\/app(\?.*)?$/, { timeout: 30_000 });
}

export { expect };

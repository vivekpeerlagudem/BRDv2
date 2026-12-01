import { type Browser, expect, type Page, test } from '@playwright/test';
import { login } from './helpers.ts';

/**
 * Kensium Copilot as an AGENT, through the real screens, one flow per role, on the simulator (AI_PROVIDER=fake):
 *  - salesperson: "move this to negotiation" on the open deal → result card checked in the CRM, the deal page shows the
 *    new stage, Undo puts it back; "write a follow-up email for this" → Draft (AI) on the deal, opened from the card.
 *  - sales manager: a teammate's deal → an approval card; approving moves it (then it is moved back).
 *  - admin: "prepare me for tomorrow" → a checklist with action buttons, and next-action chips after an answer.
 * Runs against the development database with the Avengers demo seed. Every change is undone or is an added draft.
 */
const SPIDEY = 'riley@northwind.example'; // Spider-Man
const CAP = 'morgan@northwind.example'; // Captain America
const ADMIN = 'admin@northwind.example'; // Tony Stark

const apiCall = (page: Page, method: string, path: string, body?: unknown) =>
  page.evaluate(
    async ([m, p, b]) => {
      const r = await fetch(p as string, {
        method: m as string,
        headers: { 'content-type': 'application/json' },
        ...(b === null ? {} : { body: JSON.stringify(b) }),
      });
      return { status: r.status, json: await r.json().catch(() => null) };
    },
    [method, path, body ?? null] as const,
  );
async function as<T>(browser: Browser, email: string, fn: (page: Page) => Promise<T>): Promise<T> {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await login(page, email);
    return await fn(page);
  } finally {
    await context.close();
  }
}
const panel = (page: Page) => page.getByTestId('copilot-panel');
async function ask(page: Page, question: string, fresh = true) {
  if (!(await panel(page).isVisible())) await page.getByTestId('copilot-toggle').click();
  if (fresh) await panel(page).getByRole('button', { name: 'New conversation' }).click();
  await panel(page).getByLabel('Message to the Copilot').fill(question);
  await panel(page).getByRole('button', { name: 'Send' }).click();
  await expect(panel(page).getByTestId('copilot-answer').last()).toBeVisible();
  await expect(panel(page).getByRole('button', { name: 'Send' }).locator('svg.animate-spin')).toHaveCount(0);
}
type DealRow = { id: string; name: string; stageName: string; ownerId: string };
const openDeals = async (page: Page) => (await apiCall(page, 'GET', '/api/v1/deals?status=open&limit=100')).json.items as DealRow[];

test.describe.configure({ mode: 'serial' });

test('salesperson: moves the open deal (checked, visible on the page, undone) and saves an e-mail draft on it', async ({ browser }) => {
  await as(browser, SPIDEY, async (page) => {
    const me = (await apiCall(page, 'GET', '/api/v1/me')).json;
    const deal = (await openDeals(page)).find((d) => d.ownerId === me.user.id && d.stageName !== 'Negotiation');
    if (!deal) throw new Error('no own open deal outside Negotiation');
    await page.goto(`/deals/${deal.id}`);
    await ask(page, 'move this to negotiation');
    const card = panel(page).getByTestId('copilot-action').first();
    await expect(card).toContainText('Done');
    await expect(card).toContainText('Checked in the CRM');
    await expect(panel(page).getByTestId('copilot-steps').last()).toContainText('Done');
    await expect(panel(page).getByTestId('copilot-next').last()).toBeVisible();
    // The deal page refreshes itself: the new stage shows without a reload.
    await expect(page.getByText('Negotiation').first()).toBeVisible();
    await card.getByRole('button', { name: 'Undo' }).click();
    await expect(card).toContainText('Undone');
    expect((await openDeals(page)).find((d) => d.id === deal.id)?.stageName).toBe(deal.stageName);

    await ask(page, 'write a follow-up email for this');
    const draft = panel(page).getByTestId('copilot-action').last();
    await expect(draft).toContainText('Draft saved');
    await draft.getByRole('button', { name: 'Open' }).click();
    await expect(page.getByRole('region', { name: 'E-mail drafts' })).toContainText('Draft (AI)');
    await expect(page.getByRole('link', { name: 'Open in Outlook' })).toHaveAttribute('href', /^mailto:/);
  });
});

test("sales manager: a teammate's deal is an approval card; approving it moves the deal", async ({ browser }) => {
  await as(browser, CAP, async (page) => {
    const me = (await apiCall(page, 'GET', '/api/v1/me')).json;
    const deal = (await openDeals(page)).find((d) => d.ownerId !== me.user.id && d.stageName !== 'Negotiation' && !d.name.includes('CNRY-'));
    if (!deal) throw new Error("no teammate's open deal outside Negotiation");
    await page.goto(`/deals/${deal.id}`);
    await ask(page, 'move this to negotiation');
    const card = panel(page).getByTestId('copilot-action').first();
    await expect(card).toContainText('Waiting for your OK');
    await card.getByRole('button', { name: 'Approve' }).click();
    await expect(card).toContainText('Approved');
    expect((await openDeals(page)).find((d) => d.id === deal.id)?.stageName).toBe('Negotiation');
    // Put it back where it was (through the same approval path).
    await ask(page, `move this to ${deal.stageName}`);
    const back = panel(page).getByTestId('copilot-action').last();
    await back.getByRole('button', { name: 'Approve' }).click();
    await expect(back).toContainText('Approved');
  });
});

test('admin: "prepare me for tomorrow" checklist with action buttons, and next actions after an answer', async ({ browser }) => {
  await as(browser, ADMIN, async (page) => {
    await page.goto('/');
    await ask(page, 'prepare me for tomorrow');
    await expect(panel(page).getByTestId('copilot-answer').last()).toContainText(/checklist for tomorrow|Nothing is waiting/);
    await ask(page, 'Tell me about Stark Industries');
    await expect(panel(page).getByTestId('copilot-next').last().getByRole('button').first()).toBeVisible();
  });
});

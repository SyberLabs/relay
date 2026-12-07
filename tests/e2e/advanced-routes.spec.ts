import { expect, test } from '@playwright/test';

test('retired Advanced and alias bookmarks land on Runtime', async ({ page }) => {
  await page.goto('/signin-with-chatgpt?return_to=/');
  for (const path of [
    '/advanced',
    '/advanced/review',
    '/advanced/preferences',
    '/advanced/plan',
    '/plan',
    '/preferences',
    '/review',
  ]) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/$/);
  }
});

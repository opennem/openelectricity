import { test, expect } from '@playwright/test';

/**
 * SvelteKit 3 keeps a record for each history entry and expects one for the
 * entry it is on. Going Back into an entry made by an earlier document that
 * went away without saving those records (iOS Safari doesn't fire
 * `beforeunload`) left it without one, so the next navigation threw and links
 * stopped working until a reload (Sentry OPENELECTRICITY-SVELTEKIT-5J,
 * https://github.com/sveltejs/kit/issues/17500). Fixed upstream in
 * `@sveltejs/kit@3.5.3` (https://github.com/sveltejs/kit/pull/17501).
 */
test('links keep working after going Back into an entry an earlier document made', async ({
	page
}) => {
	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));

	// Only the first document: it goes away without saving its history records
	await page.addInitScript(() => {
		if (sessionStorage.getItem('e2e:first-document-done')) return;
		sessionStorage.setItem('e2e:first-document-done', 'true');
		for (const type of ['beforeunload', 'visibilitychange']) {
			addEventListener(type, (event) => event.stopImmediatePropagation(), { capture: true });
		}
	});

	await page.goto('/about');
	await expect(page.locator('html[data-hydrated]')).toBeAttached();
	await page.locator('nav a[href="/analysis"]').click();
	await expect(page).toHaveURL(/\/analysis$/);
	await page.locator('nav a[href="/about"]').click();
	await expect(page).toHaveURL(/\/about$/);

	await page.reload();
	await expect(page.locator('html[data-hydrated]')).toBeAttached();
	await page.goBack();
	await expect(page).toHaveURL(/\/analysis$/);

	await page.locator('nav a[href="/about"]').click();
	await expect(page).toHaveURL(/\/about$/);
	await page.goBack();
	await expect(page).toHaveURL(/\/analysis$/);

	expect(errors).toEqual([]);
});

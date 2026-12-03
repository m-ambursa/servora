import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { CUSTOMERS, STAFF } from './support/constants.mjs';
import { payByCard, pdfFile, pngFile, signIn, staffApi, totp } from './helpers';

const NIN = '12345678901';

/** Fills and saves the business-name form; ends on the new request's page. */
async function startBusinessName(page: Page, name: string) {
  await page.goto('/requests/new/cac-business-name');
  await expect(page.getByText(/not a government agency/).first()).toBeVisible();
  await page.getByRole('radio').first().check();

  const business = page.getByRole('group', { name: 'Business' });
  await business.getByLabel('Proposed name (first choice)').fill(`${name} Ventures`);
  await business.getByLabel('Proposed name (second choice)').fill(`${name} Enterprises`);
  await business.getByLabel('What the business does').fill('Retail of phones and accessories');
  await business.getByLabel('Business address: street').fill('12 Allen Avenue');
  await business.getByLabel('City or town').fill('Ikeja');
  await business.getByLabel('State').selectOption('Lagos');

  const owner = page.getByRole('group', { name: 'Proprietor' });
  await owner.getByLabel('Full name (as on your ID)').fill('Dayo Tester');
  await owner.getByLabel('Date of birth').fill('1990-05-17');
  await owner.getByLabel('Occupation').fill('Trader');
  await owner.getByLabel('Phone number').fill('08031111104');
  await owner.getByLabel('Email address').fill('dayo@example.com');
  await owner.getByLabel('Home address: street').fill('4 Bode Thomas Street');
  await owner.getByLabel('City or town').fill('Surulere');
  await owner.getByLabel('State').selectOption('Lagos');

  // Client-side validation uses the same schema as the API.
  const nin = page.getByRole('group', { name: 'Protected details' }).getByLabel('Proprietor’s NIN');
  await nin.fill('123');
  await page.getByRole('button', { name: 'Save and continue' }).click();
  await expect(page.getByText('NIN must be 11 digits')).toBeVisible();
  await nin.fill(NIN);
  await page.getByRole('button', { name: 'Save and continue' }).click();
  await page.waitForURL(/\/requests\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId('request-status')).toHaveText('Draft');
  // The NIN is never shown back in full.
  await expect(page.getByText(NIN)).toHaveCount(0);
}

async function upload(page: Page, type: string, file: ReturnType<typeof pngFile>) {
  await page.getByLabel('Document type').selectOption({ label: type });
  await page.locator('input[type="file"]').setInputFiles(file);
}

test.describe('business services', () => {
  test('CAC business name: form, uploads, payment, partner work and certificate delivery', async ({
    page,
    browser,
    request,
    clientIp,
  }) => {
    test.setTimeout(150_000);
    await signIn(page, CUSTOMERS.business, '/requests');
    await startBusinessName(page, 'Dayo');
    const requestUrl = page.url();
    const requestId = requestUrl.split('/').pop()!;

    await upload(page, 'Valid ID', pngFile('id-card.png'));
    await upload(page, 'Passport photograph', pngFile('photo.png'));
    await upload(page, 'Signature', pdfFile('signature.pdf'));
    await expect(page.getByText('Checked')).toHaveCount(3, { timeout: 30_000 });

    const pay = page.getByRole('button', { name: 'Continue to payment' });
    await pay.click();
    await expect(page.getByText('Please confirm you have read the notice.')).toBeVisible();
    await page.getByLabel(/I have read this notice/).check();
    await pay.click();
    await page.waitForURL(/\/orders\/[0-9a-f-]{36}$/);
    await expect(page.getByText('Business service')).toBeVisible();
    await payByCard(page);
    await page.getByRole('link', { name: 'View request' }).click();
    await expect(page.getByTestId('request-status')).toHaveText('Submitted');

    // Back office (no admin UI until Phase 7): a manager reviews and offers it to the CAC agent.
    const subnet = clientIp.split('.').slice(0, 3).join('.');
    const manager = await staffApi(request, STAFF.manager, `${subnet}.251`);
    const partners = await manager.get<Array<{ id: string; type: string }>>(
      '/admin/partners?type=CAC_AGENT',
    );
    await manager.post(`/admin/service-requests/${requestId}/claim`);
    await manager.post(`/admin/service-requests/${requestId}/assign`, {
      partnerId: partners[0]!.id,
      feeKobo: '1500000',
      notes: 'Standard BN filing',
    });

    // The partner signs in with two-step verification and works in the portal.
    const partnerContext = await browser.newContext({
      extraHTTPHeaders: { 'X-Forwarded-For': `${subnet}.252` },
    });
    const agent = await partnerContext.newPage();
    await agent.goto('/login');
    await agent.getByLabel('Phone number or email').fill(STAFF.partner.email);
    await agent.getByLabel('Password').fill(STAFF.partner.password);
    await agent.getByRole('button', { name: 'Sign in' }).click();
    await expect(agent.getByRole('heading', { name: 'Two-step verification' })).toBeVisible();
    await agent.getByLabel('Code').fill(totp(STAFF.partner.totpSecret));
    await agent.getByRole('button', { name: 'Verify' }).click();
    await agent.waitForURL(/\/partner$/);

    await agent
      .getByRole('link', { name: /Business name registration/ })
      .first()
      .click();
    await expect(agent.getByText('New offer')).toBeVisible();
    // Before accepting, nothing personal is shown.
    await expect(agent.getByText('Dayo Tester')).toHaveCount(0);
    await agent.getByRole('button', { name: 'Accept' }).click();
    await expect(agent.getByText('Application details')).toBeVisible();
    await expect(agent.getByText('Dayo Ventures')).toBeVisible();

    await agent.getByLabel('Why do you need to see these?').fill('Entering NIN on the CAC portal');
    await agent.getByRole('button', { name: 'Show details' }).click();
    await expect(agent.getByText(NIN)).toBeVisible();

    // Completion is refused until the reference and certificate are in.
    await agent.getByLabel('New status').selectOption({ label: 'Completed' });
    await agent.getByRole('button', { name: 'Update status' }).click();
    await expect(
      agent.getByRole('alert').filter({ hasText: 'Enter the BN or RC number issued by CAC' }),
    ).toBeVisible();
    await expect(agent.getByText('Upload the CAC certificate')).toBeVisible();

    await agent.getByLabel('Official reference').fill('BN 7654321');
    await agent.getByRole('button', { name: 'Save reference' }).click();
    await agent.getByLabel('Document type').selectOption({ label: 'Certificate' });
    await agent.locator('input[type="file"]').setInputFiles(pdfFile('bn-certificate.pdf'));
    await expect(
      agent.getByRole('listitem').filter({ hasText: 'bn-certificate.pdf' }).getByText('Checked'),
    ).toBeVisible({ timeout: 30_000 });
    await agent.getByLabel('New status').selectOption({ label: 'Completed' });
    await agent
      .getByRole('textbox', { name: 'Note to the customer' })
      .fill('Registered. Certificate attached.');
    await agent.getByRole('button', { name: 'Update status' }).click();
    await expect(agent.getByText('Update progress')).toHaveCount(0);
    await expect(agent.getByText('Work completed')).toBeVisible();
    await expect(agent.getByText('Dayo Ventures')).toHaveCount(0);
    await partnerContext.close();

    // The customer gets the reference and the certificate.
    await page.goto(requestUrl);
    await expect(page.getByText('Official reference: BN 7654321')).toBeVisible();
    await expect(page.getByText('Registered. Certificate attached.')).toBeVisible();
    const download = page.waitForEvent('download');
    await page.getByRole('button', { name: 'Download bn-certificate.pdf' }).click();
    expect((await download).suggestedFilename()).toBe('bn-certificate.pdf');
  });

  test('bad uploads are refused and leave nothing to submit', async ({ page }) => {
    await signIn(page, CUSTOMERS.business, '/requests');
    await startBusinessName(page, 'Kemi');

    // Wrong type and oversize are stopped before anything is uploaded.
    await page.locator('input[type="file"]').setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.alloc(500, 65),
    });
    await expect(page.getByText('Upload a PDF, JPG or PNG file.')).toBeVisible();
    await page.locator('input[type="file"]').setInputFiles({
      name: 'huge.png',
      mimeType: 'image/png',
      buffer: Buffer.alloc(5 * 1024 * 1024 + 1, 1),
    });
    await expect(page.getByText('Files must be 5 MB or smaller.')).toBeVisible();

    // Named like an image but not one: the server reads the bytes and refuses it.
    await upload(page, 'Valid ID', {
      name: 'fake.png',
      mimeType: 'image/png',
      buffer: Buffer.alloc(500, 65),
    });
    await expect(
      page.getByText('This file is not a valid PDF, JPG or PNG.', { exact: false }),
    ).toBeVisible();

    // A file that fails the malware check is deleted and reported.
    await upload(
      page,
      'Valid ID',
      pngFile('infected.png', 'X5O!P%@AP EICAR-STANDARD-ANTIVIRUS-TEST-FILE'),
    );
    await expect(page.getByText(/failed our security check/)).toBeVisible({ timeout: 30_000 });

    await expect(page.getByText(/Upload these first: Valid ID/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue to payment' })).toBeDisabled();

    // The draft can be cancelled at no cost.
    await page.getByRole('button', { name: 'Cancel this request' }).click();
    await expect(page.getByText('Nothing has been paid')).toBeVisible();
    await page.getByLabel('Why are you cancelling?').fill('Changed my mind');
    await page.getByRole('button', { name: 'Cancel request' }).click();
    await expect(page.getByTestId('request-status')).toHaveText('Cancelled');
  });
});

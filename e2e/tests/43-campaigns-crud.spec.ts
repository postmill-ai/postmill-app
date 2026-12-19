import { expect, test } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { PageAuditor } from './lib/audit';

/**
 * Campaigns CRUD e2e (route /campaigns, component campaigns.page.tsx).
 *
 * One sequential test: create → verify in list → edit → verify → delete → verify gone.
 * CRUD steps record findings and gaps; API errors and 429 contamination are included in
 * the report. The colour round-trip and fixture cleanup use hard acceptance assertions.
 *
 * Create/edit live in CreateEditCampaignModal since KAN-95 (PR #599, v1.7.0) simplified
 * the New Campaign form — the page only exposes a "New" button, and the dialog submits
 * with "Create campaign" / "Save changes". Colour swatches keep their hex aria-labels.
 *
 * Output: e2e/results-campaigns.json + console summary.
 */

interface ApiHit {
  method: string;
  url: string;
  status: number;
}

test('campaigns CRUD — create / update / delete', async ({ page }) => {
  test.setTimeout(120_000);

  const auditor = new PageAuditor(page).attach();

  const findings: any = {
    route: '/campaigns',
    formPresent: false,
    created: false,
    createStatus: null as number | null,
    updated: false,
    updateStatus: null as number | null,
    deleted: false,
    deleteStatus: null as number | null,
    uniqueName: '',
    editedName: '',
    createColor: undefined as string | null | undefined,
    storedColor: undefined as string | null | undefined,
    redSelectedAfterReload: false,
    createGoals: null as any,
    storedGoals: null as any,
    editGoalTarget: null as string | null,
    updatedGoals: null as any,
    updateColor: undefined as string | null | undefined,
    clearedColor: undefined as string | null | undefined,
    defaultSelectedAfterClear: false,
    gaps: [] as string[],
    notes: [] as string[],
    apiErrors: [] as string[],
    consoleErrors: [] as string[],
    contaminated: false,
  };

  const uniqueName = `E2E-Camp-${Date.now()}`;
  const editedName = `${uniqueName}-edited`;
  findings.uniqueName = uniqueName;
  findings.editedName = editedName;
  let createdId = '';
  let campaignsUrl = '';

  const readCampaign = async () => {
    if (!createdId || !campaignsUrl) return undefined;
    const response = await page.request.get(campaignsUrl);
    if (!response.ok()) return undefined;
    const campaigns = await response.json();
    return campaigns.find((campaign: any) => campaign.id === createdId);
  };

  const readCampaignColor = async () => (await readCampaign())?.color;

  const openEdit = async () => {
    const card = page.locator(`a[href="/campaigns/${createdId}"]`);
    await card.getByRole('button', { name: /campaign actions/i }).click();
    await page.getByRole('menuitem', { name: /^edit$/i }).click();
    await page.getByRole('button', { name: /^save changes$/i }).waitFor({ timeout: 5000 });
  };

  // Track mutating campaign calls live so we can attribute statuses to each step.
  // Local runs call the backend origin directly (no /api prefix), so match the
  // collection/item path and method rather than a URL prefix.
  const apiHits: ApiHit[] = [];
  page.on('response', (res) => {
    const url = res.url();
    if (!/\/campaigns(\/|\?|$)/.test(url)) return;
    const method = res.request().method();
    if (!['POST', 'PUT', 'DELETE'].includes(method)) return;
    try {
      const u = new URL(url);
      apiHits.push({
        method,
        url: u.pathname,
        status: res.status(),
      });
    } catch {
      /* ignore parse errors */
    }
  });

  const lastStatus = (method: RegExp, urlMatch?: RegExp): number | null => {
    const matched = apiHits.filter(
      (h) => method.test(h.method) && (!urlMatch || urlMatch.test(h.url)),
    );
    return matched.length ? matched[matched.length - 1].status : null;
  };

  // ---- Step 1: load page + open the create dialog --------------------------------
  try {
    await page.goto('/campaigns', { timeout: 30000 });
    await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
    // Let the /campaigns SWR fetch resolve before probing the header actions.
    await page.waitForTimeout(1500);

    if (/\/auth\//.test(page.url())) {
      findings.notes.push('REDIRECTED_TO_AUTH — not authenticated');
    }

    const newButton = page.getByRole('button', { name: /^new$/i }).first();
    if (await newButton.isVisible({ timeout: 4000 }).catch(() => false)) {
      await newButton.click();
    } else {
      findings.gaps.push('GAP: New Campaign button not found on /campaigns');
    }
    await page.getByRole('dialog').first().waitFor({ timeout: 5000 }).catch(() => {});

    findings.formPresent = await page
      .getByPlaceholder(/campaign name/i)
      .first()
      .isVisible({ timeout: 3000 })
      .catch(() => false);
    if (!findings.formPresent) {
      findings.gaps.push('GAP: campaign name input not found in the create dialog');
    }
  } catch (e: any) {
    findings.notes.push('FORM_PROBE_ERROR: ' + String(e.message).slice(0, 100));
  }

  // ---- Step 2: CREATE ------------------------------------------------------------------
  try {
    if (findings.formPresent) {
      const nameInput = page.getByPlaceholder(/campaign name/i).first();
      await nameInput.fill(uniqueName, { timeout: 5000 });

      // Optional description input.
      const desc = page.getByPlaceholder(/optional description/i).first();
      if (await desc.isVisible({ timeout: 1500 }).catch(() => false)) {
        await desc.fill('created by e2e').catch(() => {});
      } else {
        findings.notes.push('description input not found (optional)');
      }

      await page.getByRole('button', { name: '#e5484d', exact: true }).click();

      // Add a goal on the v1.7.0 New Campaign form (KAN-95): type + target.
      await page.getByRole('button', { name: /add goal/i }).click();
      await page.locator('select[name="goals.0.metric"]').selectOption('likes');
      await page.getByLabel('Target', { exact: true }).fill('250');

      const saveBtn = page.getByRole('button', { name: /^create campaign$/i }).first();
      if (await saveBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
        const createResponsePromise = page.waitForResponse(
          (r) =>
            /\/campaigns(\?|$)/.test(r.url()) && r.request().method() === 'POST',
          { timeout: 10000 },
        );
        await saveBtn.click({ timeout: 5000 }).catch((e) =>
          findings.notes.push('CREATE_CLICK_ERROR: ' + String(e.message).slice(0, 60)),
        );
        const createResponse = await createResponsePromise.catch(() => null);
        if (createResponse) {
          campaignsUrl = createResponse.url();
          findings.createColor = createResponse.request().postDataJSON().color;
          const createdCampaign = await createResponse.json();
          createdId = createdCampaign.id;
          findings.createGoals = createdCampaign.goals;
        }
      } else {
        findings.gaps.push('GAP: Create campaign button not found');
      }

      // Wait for the dialog to close and the list to refresh after the POST.
      await page.waitForTimeout(1500);

      findings.createStatus = lastStatus(/POST/, /\/campaigns$/);

      // Verify the new campaign appears in the list.
      const created = page.getByText(uniqueName).first();
      findings.created = await created.isVisible({ timeout: 6000 }).catch(() => false);
      const storedCampaign = await readCampaign();
      findings.storedColor = storedCampaign?.color;
      findings.storedGoals = storedCampaign?.goals ?? null;
      if (!findings.created) {
        findings.notes.push(
          `created campaign "${uniqueName}" did not appear in list (status=${findings.createStatus})`,
        );
      }
    } else {
      findings.notes.push('skipped CREATE — no form');
    }
  } catch (e: any) {
    findings.notes.push('CREATE_ERROR: ' + String(e.message).slice(0, 100));
  }

  // ---- Step 3: UPDATE ------------------------------------------------------------------
  try {
    if (findings.created) {
      await page.reload({ waitUntil: 'networkidle' });
      await openEdit();
      const redSwatch = page.getByRole('button', { name: '#e5484d', exact: true });
      findings.redSelectedAfterReload = /ring-2/.test(
        (await redSwatch.getAttribute('class')) || '',
      );

      {
        // The dialog is reused for editing — name input is now prefilled.
        const editNameInput = page.getByPlaceholder(/campaign name/i).first();
        const target = (await editNameInput.isVisible({ timeout: 2000 }).catch(() => false))
          ? editNameInput
          : page.getByRole('textbox').first();

        await target.fill(editedName, { timeout: 5000 }).catch((e) =>
          findings.notes.push('EDIT_FILL_ERROR: ' + String(e.message).slice(0, 60)),
        );

        // The saved goal round-trips into the edit dialog; change its target.
        const goalTarget = page.getByLabel('Target', { exact: true }).first();
        findings.editGoalTarget = await goalTarget.inputValue().catch(() => null);
        await goalTarget.fill('300');

        await page.getByRole('button', { name: /^default$/i }).click();
        const updateBtn = page.getByRole('button', { name: /^save changes$/i }).first();
        if (await updateBtn.isVisible({ timeout: 3000 }).catch(() => false)) {
          const updateResponsePromise = page.waitForResponse(
            (r) => /\/campaigns\//.test(r.url()) && r.request().method() === 'PUT',
            { timeout: 10000 },
          );
          await updateBtn.click({ timeout: 5000 }).catch((e) =>
            findings.notes.push('UPDATE_CLICK_ERROR: ' + String(e.message).slice(0, 60)),
          );
          const updateResponse = await updateResponsePromise.catch(() => null);
          findings.updateColor = updateResponse?.request().postDataJSON().color;
        } else {
          findings.gaps.push('GAP: Save changes button not found in edit mode');
        }

        await page.waitForTimeout(1500);

        findings.updateStatus = lastStatus(/PUT/, /\/campaigns\//);

        const editedVisible = page.getByText(editedName).first();
        findings.updated = await editedVisible.isVisible({ timeout: 6000 }).catch(() => false);
        if (!findings.updated) {
          findings.notes.push(
            `edited name "${editedName}" not shown in list (status=${findings.updateStatus})`,
          );
        }

        findings.clearedColor = await readCampaignColor();
        findings.updatedGoals = (await readCampaign())?.goals ?? null;
        await page.reload({ waitUntil: 'networkidle' });
        await openEdit();
        const defaultSwatch = page.getByRole('button', { name: /^default$/i });
        findings.defaultSelectedAfterClear = /ring-2/.test(
          (await defaultSwatch.getAttribute('class')) || '',
        );
        await page.getByRole('button', { name: /^cancel$/i }).first().click().catch(() => {});
      }
    } else {
      findings.notes.push('skipped UPDATE — campaign was not created');
    }
  } catch (e: any) {
    findings.notes.push('UPDATE_ERROR: ' + String(e.message).slice(0, 100));
  }

  // ---- Step 4: DELETE ------------------------------------------------------------------
  try {
    // Delete the row matching whichever name is currently present.
    const liveName = findings.updated ? editedName : uniqueName;
    if (findings.created) {
      const card = page.locator(`a[href="/campaigns/${createdId}"]`);
      const cardActions = card.getByRole('button', { name: /campaign actions/i });

      if (await cardActions.isVisible({ timeout: 3000 }).catch(() => false)) {
        await cardActions.click();
        await page.getByRole('menuitem', { name: /^delete$/i }).click();

        const confirm = page.getByRole('button', { name: /^yes, delete it!$/i }).last();
        const deleteResponsePromise = page.waitForResponse(
          (r) => /\/campaigns\//.test(r.url()) && r.request().method() === 'DELETE',
          { timeout: 10000 },
        );
        if (await confirm.isVisible({ timeout: 1500 }).catch(() => false)) {
          await confirm.click({ timeout: 3000 }).catch(() => {});
        }
        await deleteResponsePromise.catch(() => {});
        await page.waitForTimeout(1500);

        findings.deleteStatus = lastStatus(/DELETE/, /\/campaigns\//);

        // Verify the campaign disappeared from the list.
        const stillThere = page.getByText(liveName).first();
        const gone = !(await stillThere.isVisible({ timeout: 3000 }).catch(() => false));
        findings.deleted = gone;
        if (!gone) {
          findings.notes.push(
            `campaign "${liveName}" still visible after delete (status=${findings.deleteStatus})`,
          );
        }
      } else {
        findings.gaps.push('GAP: no Delete control found for the campaign');
      }
    } else {
      findings.notes.push('skipped DELETE — campaign was not created');
    }
  } catch (e: any) {
    findings.notes.push('DELETE_ERROR: ' + String(e.message).slice(0, 100));
  }

  // ---- Step 5: Summarize ---------------------------------------------------------------
  const snap = auditor.snapshot();
  findings.contaminated = auditor.hadThrottle();
  if (findings.contaminated) findings.notes.push('THROTTLED_429 — results contaminated');
  findings.apiErrors = snap.apiErrors.map((e) => `${e.status} ${e.method} ${e.url}`);
  findings.consoleErrors = snap.consoleErrors;
  auditor.detach();

  try {
    fs.writeFileSync(
      path.join(__dirname, '../results-campaigns.json'),
      JSON.stringify(findings, null, 2),
    );
  } catch (e: any) {
    findings.notes.push('WRITE_ERROR: ' + String(e.message).slice(0, 80));
  }

  // ---- Console summary -----------------------------------------------------------------
  console.log('\n================ CAMPAIGNS CRUD REPORT ================');
  if (findings.contaminated)
    console.log('⚠️  THROTTLE (429) HIT — results contaminated, re-run after raising API_LIMIT.\n');
  console.log(`formPresent : ${findings.formPresent}`);
  console.log(`created     : ${findings.created} (POST status ${findings.createStatus})`);
  console.log(`updated     : ${findings.updated} (PUT status ${findings.updateStatus})`);
  console.log(`deleted     : ${findings.deleted} (DELETE status ${findings.deleteStatus})`);
  console.log(`color       : POST ${findings.createColor} → GET ${findings.storedColor} → PUT ${findings.updateColor} → GET ${findings.clearedColor}`);
  console.log(`color UI    : red after reload=${findings.redSelectedAfterReload}, default after clear=${findings.defaultSelectedAfterClear}`);
  console.log(`goals       : POST ${JSON.stringify(findings.createGoals)} → GET ${JSON.stringify(findings.storedGoals)} → edit target ${findings.editGoalTarget} → PUT ${JSON.stringify(findings.updatedGoals)}`);
  if (findings.gaps.length) {
    console.log('\nGAPS:');
    for (const g of findings.gaps) console.log(`    🔴 ${g}`);
  }
  if (findings.apiErrors.length) {
    console.log('\nAPI ERRORS:');
    for (const a of findings.apiErrors) console.log(`    ${a}`);
  }
  if (findings.consoleErrors.length) {
    console.log('\nCONSOLE ERRORS:');
    for (const c of findings.consoleErrors.slice(0, 10)) console.log(`    ${c}`);
  }
  if (findings.notes.length) {
    console.log('\nNOTES:');
    for (const n of findings.notes) console.log(`    · ${n}`);
  }
  console.log('\nFull data: e2e/results-campaigns.json');

  expect(findings.createColor).toBe('#e5484d');
  expect(findings.storedColor).toBe('#e5484d');
  expect(findings.redSelectedAfterReload).toBe(true);
  expect(findings.updateColor).toBeNull();
  expect(findings.clearedColor).toBeNull();
  expect(findings.defaultSelectedAfterClear).toBe(true);
  expect(findings.createGoals).toEqual([{ metric: 'likes', target: 250 }]);
  expect(findings.storedGoals).toEqual([{ metric: 'likes', target: 250 }]);
  expect(findings.editGoalTarget).toBe('250');
  expect(findings.updatedGoals).toEqual([{ metric: 'likes', target: 300 }]);
  expect(findings.deleted).toBe(true);
});

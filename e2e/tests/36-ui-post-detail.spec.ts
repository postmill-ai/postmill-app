import { test, expect, type Page, type Route } from '@playwright/test';

const POST_ID = 'post-1';
const GROUP_ID = 'group-1';
const CAMPAIGN_ID = 'camp-1';

const json = (route: Route, body: unknown, status = 200) =>
  route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });

type MockPost = {
  id: string;
  group: string;
  state: 'DRAFT' | 'QUEUE' | 'PUBLISHED';
  content: string;
  image: never[];
  publishDate: string;
  createdAt: string;
  updatedAt: string;
  creationMethod: string;
  campaignId: string | null;
  approvalStatus: 'pending' | 'approved' | 'rejected' | null;
  approvedAt?: string | null;
  approvedById?: string | null;
  releaseURL?: string;
  releaseId?: string;
  integration: {
    id: string;
    name: string;
    providerIdentifier: string;
    picture: null;
  };
};

const makePost = (overrides: Partial<MockPost> = {}): MockPost => ({
  id: POST_ID,
  group: GROUP_ID,
  state: 'DRAFT',
  content: 'Fresh bread, fresh feed.',
  image: [],
  publishDate: '2027-01-15T12:00:00.000Z',
  createdAt: '2027-01-10T09:00:00.000Z',
  updatedAt: '2027-01-10T09:00:00.000Z',
  creationMethod: 'WEB',
  campaignId: null,
  approvalStatus: null,
  integration: {
    id: 'int-1',
    name: 'Sunny Bakery',
    providerIdentifier: 'bluesky',
    picture: null,
  },
  ...overrides,
});

async function installPostDetailMocks(page: Page, initialPost: MockPost) {
  const state = {
    post: initialPost,
    analyticsRequests: [] as string[],
    statisticsRequests: [] as string[],
    bestTimeRequests: [] as string[],
    dateUpdates: [] as any[],
    scheduleUpdates: [] as any[],
    approvalActions: [] as string[],
    unexpectedMutations: [] as string[],
  };

  await page.route('**/*', async (route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const isApi =
      url.pathname.startsWith('/api/') ||
      url.hostname === 'api.postmill.ai' ||
      url.port === '3000';
    if (!isApi) {
      if (url.hostname.endsWith('.ingest.us.sentry.io')) {
        return json(route, {});
      }
      return route.continue();
    }

    const pathname = url.pathname.startsWith('/api/')
      ? url.pathname.slice(4)
      : url.pathname;

    if (method === 'GET' && pathname === '/user/self') {
      return json(route, {
        id: 'e2e-user',
        email: 'qa@example.test',
        orgId: 'e2e-org',
        role: 'owner',
        tier: 'PRO',
        isSuperAdmin: true,
        activated: true,
        setupCompleted: true,
        profile: { name: 'QA Owner' },
      });
    }
    if (method === 'GET' && pathname === '/user/organizations') {
      return json(route, [
        { id: 'e2e-org', name: 'E2E Org', users: [{ disabled: false }] },
      ]);
    }
    if (method === 'GET' && pathname === '/settings/roles/me') {
      return json(route, {
        role: 'owner',
        permissions: ['posts:manage'],
        isSuperAdmin: true,
      });
    }
    if (method === 'GET' && pathname === '/settings/team') {
      return json(route, { users: [] });
    }
    if (method === 'GET' && pathname === '/integrations/list') {
      return json(route, { integrations: [] });
    }
    if (method === 'GET' && pathname === '/providers/catalog') {
      return json(route, []);
    }
    if (method === 'GET' && pathname === '/campaigns') {
      return json(route, []);
    }
    if (method === 'GET' && pathname === '/posts') {
      return json(route, { posts: [] });
    }
    if (method === 'GET' && pathname === `/posts/${POST_ID}`) {
      return json(route, {
        id: POST_ID,
        group: GROUP_ID,
        settings: {},
        integrationPicture: null,
        posts: [state.post],
      });
    }
    if (method === 'GET' && pathname === `/posts/group/${GROUP_ID}`) {
      return json(route, { group: GROUP_ID, posts: [state.post] });
    }
    if (method === 'GET' && pathname === `/campaigns/${CAMPAIGN_ID}`) {
      return json(route, { id: CAMPAIGN_ID, name: 'Winter Launch' });
    }
    if (method === 'GET' && pathname.startsWith('/public/v1/analytics/post/')) {
      state.analyticsRequests.push(url.pathname + url.search);
      return json(route, {
        metrics: {
          views: [{ date: '2027-01-01', value: 100 }],
          likes: [{ date: '2027-01-01', value: 25 }],
        },
      });
    }
    if (method === 'GET' && pathname === `/posts/${POST_ID}/statistics`) {
      state.statisticsRequests.push(url.pathname);
      return json(route, { clicks: [] });
    }
    if (method === 'GET' && pathname === '/public/v1/analytics/best-time') {
      state.bestTimeRequests.push(url.search);
      return json(route, {
        heatmap: [],
        bestSlots: [
          {
            day: 2,
            hour: 9,
            avgEngagement: 42,
            postCount: 8,
            confidence: 'high',
          },
        ],
      });
    }
    if (method === 'PUT' && pathname === `/posts/${POST_ID}/date`) {
      const body = request.postDataJSON();
      state.dateUpdates.push(body);
      state.post.publishDate = new Date(`${body.date}Z`).toISOString();
      return json(route, state.post);
    }
    if (method === 'PUT' && pathname === `/posts/${POST_ID}/status`) {
      const body = request.postDataJSON();
      state.scheduleUpdates.push(body);
      state.post.state = body.status === 'schedule' ? 'QUEUE' : 'DRAFT';
      return json(route, { id: POST_ID, state: state.post.state });
    }
    if (
      method === 'POST' &&
      pathname === `/campaigns/${CAMPAIGN_ID}/drafts/${POST_ID}/approve`
    ) {
      state.approvalActions.push('approve');
      state.post.approvalStatus = 'approved';
      state.post.approvedAt = '2027-01-11T10:00:00.000Z';
      state.post.approvedById = 'e2e-user';
      return json(route, { id: POST_ID, approvalStatus: 'approved' });
    }
    if (
      method === 'POST' &&
      pathname === `/campaigns/${CAMPAIGN_ID}/drafts/${POST_ID}/reject`
    ) {
      state.approvalActions.push('reject');
      state.post.approvalStatus = 'rejected';
      state.post.approvedAt = null;
      state.post.approvedById = null;
      return json(route, { id: POST_ID, approvalStatus: 'rejected' });
    }
    if (method === 'GET' && pathname === `/posts/${POST_ID}/social-comments`) {
      return json(route, {
        comments: [
          {
            id: 'comment-1',
            postId: POST_ID,
            integrationId: 'int-1',
            platformCommentId: 'platform-comment-1',
            parentPlatformCommentId: null,
            authorId: 'reader-1',
            authorName: 'Bread Fan',
            authorUsername: 'breadfan',
            authorPicture: null,
            content: 'Looks delicious!',
            likeCount: 0,
            replyCount: 0,
            likedByMe: false,
            isOwn: false,
            platformCreatedAt: '2027-01-15T13:00:00.000Z',
          },
        ],
        nextCursor: null,
        unreadCount: 0,
      });
    }
    if (
      method === 'GET' &&
      pathname === `/posts/${POST_ID}/social-comments/unread-count`
    ) {
      return json(route, { unreadCount: 0 });
    }
    if (
      method === 'POST' &&
      pathname === `/posts/${POST_ID}/social-comments/read`
    ) {
      return json(route, {});
    }
    if (method === 'POST' && pathname === '/user/preferred-language') {
      return json(route, {});
    }
    if (
      method === 'GET' &&
      [
        '/sets',
        '/posts/tags',
        '/announcements',
        '/notifications',
        '/brands',
      ].includes(pathname)
    ) {
      return json(route, []);
    }
    if (method === 'GET' && pathname === '/signatures/default') {
      return json(route, {});
    }
    if (method === 'GET') {
      return json(route, {});
    }

    state.unexpectedMutations.push(`${method} ${pathname}`);
    return json(route, { message: 'Unexpected API mutation blocked' }, 503);
  });

  return state;
}

test.beforeEach(({}, testInfo) => {
  test.skip(
    testInfo.project.name !== 'mocked-post-detail',
    'Runs only with playwright.post-detail.config.ts and loopback route mocks',
  );
});

test('draft defers analytics, applies best time, and schedules with one primary action', async ({
  page,
}) => {
  const state = await installPostDetailMocks(page, makePost());
  await page.goto(`/posts?post=${POST_ID}`);
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByText('Bluesky · Sunny Bakery', { exact: true }),
  ).toBeVisible({
    timeout: 60_000,
  });
  await expect(dialog.getByTestId('draft-task-rail')).toBeVisible();
  if (process.env.POST_DETAIL_REVIEW_SCREENSHOTS === '1') {
    await page.screenshot({
      path: 'test-results/post-detail-desktop-dark.png',
      fullPage: true,
    });
  }
  await expect(dialog.getByText('Analytics', { exact: true })).toHaveCount(0);
  await expect(dialog.getByText('Replies', { exact: true })).toHaveCount(0);
  await expect(dialog.getByText('Post ID', { exact: true })).toHaveCount(0);
  await expect(dialog.getByText('Group', { exact: true })).toHaveCount(0);
  await expect(
    dialog.getByTestId('draft-footer').locator('button.bg-btnPrimary'),
  ).toHaveCount(1);
  expect(state.analyticsRequests).toEqual([]);
  expect(state.statisticsRequests).toEqual([]);
  expect(state.bestTimeRequests).toEqual([]);

  await dialog.getByRole('button', { name: 'Best time', exact: true }).click();
  const suggestions = dialog
    .getByText('Suggested times', { exact: true })
    .locator('..');
  await expect(suggestions.getByRole('button')).toHaveCount(1);
  expect(state.bestTimeRequests).toHaveLength(1);
  expect(state.bestTimeRequests[0]).toContain('integration=int-1');
  expect(state.bestTimeRequests[0]).toContain('tz=');
  expect(state.analyticsRequests).toEqual([]);
  expect(state.statisticsRequests).toEqual([]);

  await suggestions.getByRole('button').click();
  await expect.poll(() => state.dateUpdates.length).toBe(1);
  expect(state.dateUpdates[0].action).toBe('update');
  expect(state.scheduleUpdates).toEqual([]);

  await dialog.getByTestId('schedule-draft').click();
  await expect(dialog).toHaveCount(0);
  expect(state.scheduleUpdates).toEqual([{ status: 'schedule' }]);
  expect(state.unexpectedMutations).toEqual([]);
});

test('campaign approval and rejection update without a page reload', async ({
  page,
}) => {
  const state = await installPostDetailMocks(
    page,
    makePost({ campaignId: CAMPAIGN_ID, approvalStatus: 'pending' }),
  );
  await page.goto(`/posts?post=${POST_ID}`);
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByText('Pending approval', { exact: true }),
  ).toBeVisible({
    timeout: 60_000,
  });
  await expect(dialog.getByTestId('schedule-draft')).toBeDisabled();
  await page.evaluate(() => {
    (window as any).__kan94Marker = 'same-document';
  });

  await dialog.getByRole('button', { name: 'Approve', exact: true }).click();
  await expect(dialog.getByText('Approved', { exact: true })).toBeVisible();
  await expect(dialog.getByTestId('schedule-draft')).toBeEnabled();
  await dialog.getByRole('button', { name: 'Reject', exact: true }).click();
  await expect(dialog.getByText('Rejected', { exact: true })).toBeVisible();
  await expect(dialog.getByTestId('schedule-draft')).toBeDisabled();

  expect(state.approvalActions).toEqual(['approve', 'reject']);
  expect(await page.evaluate(() => (window as any).__kan94Marker)).toBe(
    'same-document',
  );
  expect(state.analyticsRequests).toEqual([]);
  expect(state.statisticsRequests).toEqual([]);
  expect(state.unexpectedMutations).toEqual([]);
});

test('mobile light theme keeps Schedule primary and the picker Close secondary', async ({
  page,
  baseURL,
}) => {
  const hostname = new URL(baseURL!).hostname;
  await page
    .context()
    .addCookies([
      { name: 'mode', value: 'light', domain: hostname, path: '/' },
    ]);
  await page.setViewportSize({ width: 390, height: 844 });
  const state = await installPostDetailMocks(page, makePost());
  await page.goto(`/posts?post=${POST_ID}`);
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByTestId('schedule-draft')).toBeVisible({
    timeout: 60_000,
  });
  await expect(page.locator('body')).toHaveClass(/light/);
  await expect(
    dialog.getByTestId('draft-footer').locator('button.bg-btnPrimary'),
  ).toHaveCount(1);

  await dialog.getByText('Jan 15, 2027 12:00 PM', { exact: false }).nth(1).click();
  const pickerClose = dialog
    .getByTestId('draft-task-rail')
    .getByRole('button', { name: 'Close', exact: true });
  await expect(pickerClose).toBeVisible();
  await expect(dialog.locator('button.bg-btnPrimary')).toHaveCount(1);
  await expect(pickerClose).toHaveClass(/bg-btnSimple/);
  if (process.env.POST_DETAIL_REVIEW_SCREENSHOTS === '1') {
    await page.waitForTimeout(500);
    await page.screenshot({
      path: 'test-results/post-detail-mobile-light.png',
      fullPage: true,
    });
  }
  expect(state.analyticsRequests).toEqual([]);
  expect(state.statisticsRequests).toEqual([]);
  expect(state.unexpectedMutations).toEqual([]);
});

test('published posts retain analytics, replies, and support IDs', async ({
  page,
}) => {
  const state = await installPostDetailMocks(
    page,
    makePost({
      state: 'PUBLISHED',
      releaseId: 'release-1',
      releaseURL: 'https://bsky.app/profile/sunny.example/post/1',
    }),
  );
  await page.goto(`/posts?post=${POST_ID}`);
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Results so far', { exact: true })).toBeVisible({
    timeout: 60_000,
  });
  await expect(dialog.getByText('Views', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Likes', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Replies', { exact: true })).toBeVisible();
  await expect(
    dialog.getByText('Looks delicious!', { exact: true }),
  ).toBeVisible();
  // Internal ids stay out of Details; support copies the post id from the ⋮ menu.
  await expect(dialog.getByText('Created', { exact: true })).toBeVisible();
  await expect(dialog.getByText('Post ID', { exact: true })).toHaveCount(0);
  await expect(dialog.getByText('Group', { exact: true })).toHaveCount(0);
  await expect(dialog.getByTestId('draft-task-rail')).toHaveCount(0);
  expect(state.analyticsRequests.length).toBeGreaterThan(0);
  expect(state.statisticsRequests.length).toBeGreaterThan(0);
  expect(state.unexpectedMutations).toEqual([]);
});

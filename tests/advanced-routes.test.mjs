import test from 'node:test';
import assert from 'node:assert/strict';
import config from '../next.config.mjs';
import { PRIMARY_PAGE_LINKS, PAGE_LINKS } from '../lib/nav.ts';

void test('retired Advanced and alias bookmarks redirect to Runtime', async () => {
  const redirects = await config.redirects();
  assert.deepEqual(
    redirects.map((r) => r.source),
    ['/advanced', '/advanced/:path*', '/plan', '/preferences', '/review'],
  );
  for (const r of redirects) {
    assert.equal(r.destination, '/');
    assert.equal(r.permanent, false);
  }
});

void test('navigation no longer links to retired pages', () => {
  const hrefs = [...PRIMARY_PAGE_LINKS, ...PAGE_LINKS].map((item) => item.href);
  assert.deepEqual(hrefs, ['/', '/track', '/applications', '/profile']);
});

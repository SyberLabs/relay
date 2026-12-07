// The Advanced pages (batch review, preferences, planning) were removed in
// December 2026. Old bookmarks land on Runtime instead of a 404.
const retired = [
  '/advanced',
  '/advanced/:path*',
  '/plan',
  '/preferences',
  '/review',
];

export default {
  async redirects() {
    return retired.map((source) => ({
      source,
      destination: '/',
      permanent: false,
    }));
  },
};

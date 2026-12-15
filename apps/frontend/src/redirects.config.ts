type Redirect = {
  source: string;
  destination: string;
  permanent: boolean;
};

export const redirectsList: Redirect[] = [
  {
    source: '/launches',
    destination: '/posts',
    permanent: true,
  },
  {
    source: '/schedule',
    destination: '/posts',
    permanent: true,
  },
  {
    source: '/schedule/:path*',
    destination: '/posts/:path*',
    permanent: true,
  },
  {
    source: '/api/uploads/:path*',
    destination: '/uploads/:path*',
    permanent: true,
  },
  // Brand Studio moved from /settings/ai/brands/:id/* to /brands/:id/* in
  // v1.7.0. The legacy [id] route only kept a page for the bare path, so
  // bookmarked section links 404ed before the client-side layout redirect
  // could run. These config-level redirects run before routing and preserve
  // the request query string.
  {
    source: '/settings/ai/brands/:id/kit',
    destination: '/brands/:id/kit',
    permanent: true,
  },
  {
    source: '/settings/ai/brands/:id/knowledge',
    destination: '/brands/:id/knowledge',
    permanent: true,
  },
  {
    source: '/settings/ai/brands/:id/voice',
    destination: '/brands/:id/voice',
    permanent: true,
  },
];

export async function redirects(): Promise<Redirect[]> {
  return redirectsList;
}

import {
  formValue,
  methodNotAllowed,
  proxyAuthForm,
  readCookie,
} from '../native-auth.proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Native fallback for the login form: accepts the browser's form POST before
// React hydration (or with JavaScript disabled), forwards the credentials to
// the auth API and relays the session cookies.
export async function POST(request: Request) {
  return proxyAuthForm(request, {
    backendPath: '/auth/login',
    errorPath: '/auth/login',
    rejectionCode: 'credentials',
    buildBody: (form, req) => {
      const datafast = readCookie(req.headers.get('cookie'), 'datafast_visitor_id');
      return {
        email: formValue(form, 'email'),
        password: formValue(form, 'password'),
        provider: formValue(form, 'provider') || 'LOCAL',
        providerToken: formValue(form, 'providerToken'),
        ...(datafast ? { datafast_visitor_id: datafast } : {}),
      };
    },
  });
}

export async function GET() {
  return methodNotAllowed();
}

import { normalizeSupportedLanguage } from '@postmill-ai/helpers/translation/languages';
import {
  formValue,
  methodNotAllowed,
  proxyAuthForm,
  readCookie,
} from '../native-auth.proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// Native fallback for the registration form: accepts the browser's form POST
// before React hydration (or with JavaScript disabled), creates the account
// through the auth API and relays the session cookies. Accounts that still
// need email activation are sent to the activation screen instead.
export async function POST(request: Request) {
  return proxyAuthForm(request, {
    backendPath: '/auth/register',
    errorPath: '/auth',
    rejectionCode: 'registration',
    buildBody: (form, req) => {
      const cookies = req.headers.get('cookie');
      const preferredLanguage = normalizeSupportedLanguage(
        readCookie(cookies, 'i18next')
      );
      const datafast = readCookie(cookies, 'datafast_visitor_id');
      return {
        email: formValue(form, 'email'),
        password: formValue(form, 'password'),
        name: formValue(form, 'name'),
        company: formValue(form, 'company'),
        provider: formValue(form, 'provider') || 'LOCAL',
        providerToken: formValue(form, 'providerToken'),
        ...(preferredLanguage ? { preferredLanguage } : {}),
        ...(datafast ? { datafast_visitor_id: datafast } : {}),
      };
    },
  });
}

export async function GET() {
  return methodNotAllowed();
}

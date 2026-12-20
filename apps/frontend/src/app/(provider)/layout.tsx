import { MantineWrapper } from '@postmill-ai/react/helpers/mantine.wrapper';

export const dynamic = 'force-dynamic';
export const metadata = { title: { default: 'Postmill', template: '%s' } };
import '../tailwind.css';
import '../global.scss';
import 'react-tooltip/dist/react-tooltip.css';
import '@copilotkit/react-ui/styles.css';
import LayoutContext from '@postmill-ai/frontend/components/layout/layout.context';
import { ReactNode } from 'react';
import { jakartaSans } from '@postmill-ai/frontend/components/new-layout/jakarta-sans';
import clsx from 'clsx';
import { VariableContextComponent } from '@postmill-ai/react/helpers/variable.context';
import { NO_PAYMENTS } from '@postmill-ai/react/helpers/variable.context';
import { paymentsVariables } from '@postmill-ai/frontend/app/payments.vars';
import UtmSaver from '@postmill-ai/helpers/utils/utm.saver';
import { isNotSecuredDev } from '@postmill-ai/helpers/utils/not.secured';

export default async function AppLayout({ children }: { children: ReactNode }) {
  const paymentsVars = paymentsVariables();
  const notSecuredDev = isNotSecuredDev({
    NODE_ENV: process.env.NODE_ENV,
    NOT_SECURED: process.env.NOT_SECURED,
  });
  return (
    <html lang="en">
      <head>
        <link rel="icon" href="/favicon.ico" sizes="any" />
      </head>
      <body
        className={clsx(jakartaSans.className, 'dark text-primary bg-primary!')}
      >
        <VariableContextComponent
          language="en"
          storageProvider={'local'}
          payments={NO_PAYMENTS}
          environment={process.env.NODE_ENV!}
          backendUrl={process.env.NEXT_PUBLIC_BACKEND_URL!}
          billingEnabled={paymentsVars.billingEnabled}
          billingContactEmail={paymentsVars.billingContactEmail}
          discordUrl={process.env.NEXT_PUBLIC_DISCORD_SUPPORT!}
          frontEndUrl={process.env.FRONTEND_URL!}
          isGeneral={!!process.env.IS_GENERAL}
          genericOauth={process.env.POSTMILL_GENERIC_OAUTH === 'true'}
          oauthLogoUrl={process.env.NEXT_PUBLIC_POSTMILL_OAUTH_LOGO_URL!}
          oauthDisplayName={process.env.NEXT_PUBLIC_POSTMILL_OAUTH_DISPLAY_NAME!}
          uploadDirectory={process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY!}
          mainUrl={process.env.MAIN_URL || ''}
          mcpUrl={process.env.MCP_URL}
          dub={false}
          facebookPixel={process.env.NEXT_PUBLIC_FACEBOOK_PIXEL!}
          telegramBotName={process.env.TELEGRAM_BOT_NAME!}
          neynarClientId={process.env.NEYNAR_CLIENT_ID!}
          isSecured={!notSecuredDev}
          disableImageCompression={!!process.env.DISABLE_IMAGE_COMPRESSION}
          disableXAnalytics={!!process.env.DISABLE_X_ANALYTICS}
          sentryDsn={process.env.NEXT_PUBLIC_SENTRY_DSN!}
          extensionId={process.env.EXTENSION_ID || ''}
          transloadit={
            process.env.TRANSLOADIT_AUTH && process.env.TRANSLOADIT_TEMPLATE
              ? [
                  process.env.TRANSLOADIT_AUTH!,
                  process.env.TRANSLOADIT_TEMPLATE!,
                ]
              : []
          }
        >
          <MantineWrapper>
            <LayoutContext>
              <UtmSaver />
              {children}
            </LayoutContext>
          </MantineWrapper>
        </VariableContextComponent>
      </body>
    </html>
  );
}

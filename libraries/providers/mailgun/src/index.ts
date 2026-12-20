import { mailgunEmailModule } from './v1';
export { MailgunAdapter } from './v1/email.adapter';
const mailgunProviderModules = [mailgunEmailModule];
export default mailgunProviderModules;

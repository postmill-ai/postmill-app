// Azure OpenAI resource names become the request HOST (`<name>.openai.azure.com`).
// Pin them to a DNS label so a hostile value (`evil.com/x`, `127.0.0.1:8443/x#`)
// cannot steer a request at an arbitrary URL. Kept in one place so the AI adapter,
// the media adapter, and the save-time credential-field check cannot drift.
export const AZURE_RESOURCE_NAME_SOURCE = '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$';
export const AZURE_RESOURCE_NAME_PATTERN = new RegExp(AZURE_RESOURCE_NAME_SOURCE, 'i');

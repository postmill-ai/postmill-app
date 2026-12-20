/**
 * Re-export shim — the social provider types were relocated into
 * `@postmill-ai/provider-kernel` (step 7.5.2) so provider packages import them from
 * the kernel. The ~8 nestjs-libraries consumers and the bridge are unchanged.
 */
export type {
  ClientInformation,
  IAuthenticator,
  AnalyticsData,
  AnalyticsDataList,
  AnalyticsWindowOptions,
  GenerateAuthUrlResponse,
  AuthTokenDetails,
  ISocialMediaIntegration,
  PostResponse,
  PostDetails,
  PollDetails,
  MediaContent,
  SocialCommentAuthor,
  SocialCommentDTO,
  SocialCommentUpdate,
  ISocialMediaComments,
  FetchPageInformationResult,
  SocialProvider,
} from '@postmill-ai/provider-kernel';

export {
  incompleteAnalytics,
  isAnalyticsIncomplete,
} from '@postmill-ai/provider-kernel';

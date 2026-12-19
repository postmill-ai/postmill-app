import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { GetUserFromRequest } from '@postmill-ai/nestjs-libraries/user/user.from.request';
import { Organization, User } from '@prisma/client';
import { GetOrgFromRequest } from '@postmill-ai/nestjs-libraries/user/org.from.request';
import { NotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification.service';
import { NotificationPreferenceService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/notification-preference.service';
import { PushNotificationService } from '@postmill-ai/nestjs-libraries/database/prisma/notifications/push-notification.service';
import { FileService } from '@postmill-ai/nestjs-libraries/database/prisma/file/file.service';
import { ApiTags } from '@nestjs/swagger';
import {
  RegisterPushTokenDto,
  UpdateNotificationPreferenceDto,
} from '@postmill-ai/nestjs-libraries/dtos/notifications/notification-preference.dto';
import { UploadCompleteNotificationDto } from '@postmill-ai/nestjs-libraries/dtos/notifications/upload.complete.dto';
import { GetNotificationsDto } from '@postmill-ai/nestjs-libraries/dtos/notifications/get.notifications.dto';
import { DesignerExportCompleteDto } from '@postmill-ai/nestjs-libraries/dtos/notifications/designer-export-complete.dto';
import { ReportSaveMediaFailureDto } from '@postmill-ai/nestjs-libraries/dtos/notifications/report-save-media-failure.dto';
import { ReportMediaSavedDto } from '@postmill-ai/nestjs-libraries/dtos/notifications/report-media-saved.dto';
import { OrgRbacGuard } from '@postmill-ai/backend/services/auth/rbac/org-rbac.guard';
import { RequirePermission } from '@postmill-ai/backend/services/auth/rbac/require-permission.decorator';

@ApiTags('Notifications')
@Controller('/notifications')
@UseGuards(OrgRbacGuard)
export class NotificationsController {
  constructor(
    private _notificationsService: NotificationService,
    private _preferenceService: NotificationPreferenceService,
    private _pushService: PushNotificationService,
    private _fileService: FileService
  ) {}

  @Get('/')
  // The header bell polls the unread count every 30s and on every window focus; a long
  // session with a lot of tab switching overruns the global 600/h backstop.
  @Throttle({ default: { limit: 2000, ttl: 3600000 } })
  async mainPageList(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization
  ) {
    const total = await this._notificationsService.getMainPageCount(
      organization.id,
      user.id
    );
    return { total };
  }

  @Get('/list')
  // The open notification panel refreshes every 30s; same headroom as the count above.
  @Throttle({ default: { limit: 2000, ttl: 3600000 } })
  async notifications(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization,
    @Query() query: GetNotificationsDto
  ) {
    // page is 0-based (matches the public API); page=0 is a valid first page.
    if (query.page !== undefined && query.page >= 0) {
      return this._notificationsService.getNotificationsPaginated(
        organization.id,
        user.id,
        query.page
      );
    }
    return this._notificationsService.getNotifications(
      organization.id,
      user.id
    );
  }

  /**
   * Record rows that a partially failed save-media batch did persist. The notice
   * is private to the uploader (`Notifications.targetUserId`), not an org event, so
   * it never lands in another member's list.
   */
  @Post('/media-saved')
  @Throttle({ default: { limit: 120, ttl: 3600000 } })
  async mediaSaved(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization,
    @Body() body: ReportMediaSavedDto
  ) {
    await this._notificationsService.notifyMediaSaved({
      orgId: organization.id,
      userId: user.id,
      files: body.files,
      total: body.total,
    });
    return { success: true };
  }

  // The uploader reports save-media refusals the server never saw (a billing
  // 402 raised by the guard, a dropped connection, a body without a File row).
  // Store one durable in-app notice for the uploading user; the toast is only
  // immediate feedback and is lost on reload.
  @Post('/media-save-failed')
  @Throttle({ default: { limit: 60, ttl: 3600000 } })
  async mediaSaveFailed(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization,
    @Body() body: ReportSaveMediaFailureDto
  ) {
    await this._notificationsService.notifyMediaSaveFailed({
      orgId: organization.id,
      userId: user.id,
      files: body.files,
      total: body.total,
      status: body.status,
    });
    return { success: true };
  }

  @Patch('/:id/read')
  async markAsRead(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization,
    @Param('id') id: string
  ) {
    await this._notificationsService.markAsRead(id, user.id, organization.id);
    return { success: true };
  }

  @Post('/read-all')
  async markAllAsRead(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization
  ) {
    await this._notificationsService.markAllAsRead(organization.id, user.id);
    return { success: true };
  }

  @Post('/designer-export-complete')
  async designerExportComplete(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization,
    @Body() body: DesignerExportCompleteDto
  ) {
    await this._notificationsService.notifyDesignerExportCompleted(
      organization.id,
      user.id,
      body.count
    );
    return { success: true };
  }

  @Delete('/:id')
  async deleteNotification(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization,
    @Param('id') id: string
  ) {
    await this._notificationsService.deleteNotification(
      id,
      organization.id,
      user.id
    );
    return { success: true };
  }

  /**
   * Record a finished upload as a persistent, per-user notification. The
   * uploader is the only recipient: this is their activity, not an org event.
   * Folder ids are resolved through the org-scoped files service, so a caller
   * can never attach someone else's folder name to their notice.
   */
  @Post('/upload-complete')
  @Throttle({ default: { limit: 120, ttl: 3600000 } })
  // This endpoint reads an org folder name through the files service, so it
  // needs the same media-create permission as the upload it reports. Without
  // it, a member without media read could learn a folder name by supplying its
  // id, even though the notification row itself is their own.
  @RequirePermission('media', 'create')
  async uploadComplete(
    @GetUserFromRequest() user: User,
    @GetOrgFromRequest() organization: Organization,
    @Body() body: UploadCompleteNotificationDto
  ) {
    // A batch may have been split across destinations; fold duplicate ids so
    // one batch can never produce two notices for the same folder.
    const counts = new Map<string | null, number>();
    for (const destination of body.destinations) {
      const folderId = destination.folderId ?? null;
      counts.set(folderId, (counts.get(folderId) ?? 0) + destination.fileCount);
    }

    for (const [folderId, fileCount] of counts) {
      const destination = await this._fileService.getFolderDestination(
        organization.id,
        folderId
      );
      await this._notificationsService.notifyUploadComplete({
        orgId: organization.id,
        userId: user.id,
        folderName: destination.name,
        link: destination.link,
        fileCount,
      });
    }

    return { success: true };
  }

  @Get('/preferences')
  async getPreferences(@GetUserFromRequest() user: User) {
    return this._preferenceService.getPreferences(user.id);
  }

  // Strip unknown category keys instead of 400-ing on them: during a deploy a
  // stale frontend may POST the previous category set (or a future one). The
  // service only merges known keys, so silently dropping extras is safe and
  // avoids breaking preference saves across a version skew.
  @Post('/preferences')
  @UsePipes(
    new ValidationPipe({
      transform: true,
      whitelist: true,
      forbidNonWhitelisted: false,
    })
  )
  async updatePreferences(
    @GetUserFromRequest() user: User,
    @Body() body: UpdateNotificationPreferenceDto
  ) {
    return this._notificationsService.updatePreferences(user.id, body);
  }

  @Post('/push-tokens')
  async registerPushToken(
    @GetUserFromRequest() user: User,
    @Body() body: RegisterPushTokenDto
  ) {
    await this._pushService.registerToken(
      user.id,
      body.token,
      body.platform,
      body.deviceName
    );
    return { success: true };
  }
}

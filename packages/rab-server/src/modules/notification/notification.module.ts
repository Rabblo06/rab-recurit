import { Module } from '@nestjs/common';

import { AuthModule } from '../../engine/core-modules/auth/auth.module';
import { EntityCacheModule } from '../../engine/core-modules/entity-cache/entity-cache.module';
import { NotificationController } from './controllers/notification.controller';
import { NotificationService } from './services/notification.service';
import { NotificationUnreadCacheService } from './services/notification-unread-cache.service';
import { NotifyFastPublishService } from './services/notify-fast-publish.service';

@Module({
  imports: [AuthModule, EntityCacheModule],
  controllers: [NotificationController],
  providers: [NotificationService, NotificationUnreadCacheService, NotifyFastPublishService],
  exports: [NotificationService, NotifyFastPublishService],
})
export class NotificationModule {}

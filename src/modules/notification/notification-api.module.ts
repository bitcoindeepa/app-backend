import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { NotificationController } from './notification.controller';

/** The member-facing routes: /push/* and /notifications */
@Module({
  imports: [AuthModule],
  controllers: [NotificationController],
})
export class NotificationApiModule {}

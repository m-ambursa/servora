import { Module } from '@nestjs/common';
import { AdminUsersService } from './admin-users.service.js';
import { AdminController } from './admin.controller.js';

@Module({ controllers: [AdminController], providers: [AdminUsersService] })
export class AdminModule {}

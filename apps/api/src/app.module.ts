import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { loadConfig } from '@seedingsys/config';
import { createDb } from '@seedingsys/db';
import { systemClock } from '@seedingsys/domain';
import { AuthGuard } from './auth';
import { ConfigController } from './config.controller';
import { ImportController } from './import.controller';
import { LibraryController } from './library.controller';
import { OpsController } from './ops.controller';
import { ProfileArtworkController } from './profile-artwork.controller';
import { ProfileDetailsController } from './profile-details.controller';
import { PersonasController } from './personas.controller';
import { CommentScriptsController } from './comment-scripts.controller';
import { CommentPreviewsController } from './comment-previews.controller';
import { ScheduleController } from './schedule.controller';
import { SourceProfileScanController } from './source-profile-scan.controller';
import { FriendCollectionsController } from './friend-collections.controller';
import { CommentRolesController } from './comment-roles.controller';
import { GroupPostsController } from './group-posts.controller';
import { HotPostsController } from './hot-posts.controller';
import { AuthController } from './auth.controller';
import { ToolUsersController } from './tool-users.controller';
import { createSharedStore, createStore } from '@seedingsys/storage';
import { CLOCK, CONFIG, DB, SHARED_STORE, STORE } from './tokens';

const cfg = loadConfig();
const store = createStore(cfg);
// Local development runs the API and workers on one machine, so the ordinary store is shared too.
const shared = createSharedStore(cfg) ?? (cfg.APP_ENV === 'local' ? store : null);

@Module({
  controllers: [OpsController, ConfigController, ImportController, LibraryController, ProfileArtworkController,
    ProfileDetailsController, PersonasController, CommentPreviewsController, CommentScriptsController, ScheduleController, SourceProfileScanController,
    FriendCollectionsController, CommentRolesController, GroupPostsController, HotPostsController, AuthController, ToolUsersController],
  providers: [
    { provide: CONFIG, useValue: cfg },
    { provide: DB, useValue: createDb(cfg.DATABASE_URL) },
    { provide: CLOCK, useValue: systemClock },
    { provide: STORE, useValue: store },
    { provide: SHARED_STORE, useValue: shared },
    { provide: APP_GUARD, useClass: AuthGuard },
  ],
})
export class AppModule {}

import { Module } from '@nestjs/common';
import { McpAuthGuard } from './mcp-auth.guard';
import { McpController } from './mcp.controller';
import { McpDbService } from './mcp-db.service';
import { McpOAuthMetadataController } from './mcp-oauth-metadata.controller';

/**
 * Read-only MCP server for the BitcoinDeepa database at POST /mcp, signed in
 * with the admin dashboard account over OAuth. Only loaded when
 * MCP_DB_ENABLED=true (app.module.ts); ADMIN_AUTH and KnexService are global.
 */
@Module({
  controllers: [McpController, McpOAuthMetadataController],
  providers: [McpDbService, McpAuthGuard],
})
export class McpModule {}

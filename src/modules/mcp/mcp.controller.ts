import {
  Controller,
  Delete,
  Get,
  Logger,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { McpAuthGuard, McpRequest } from './mcp-auth.guard';
import { McpDbService } from './mcp-db.service';

/**
 * Read-only MCP endpoint for the BitcoinDeepa database, added in Claude as a
 * custom connector (Streamable HTTP, stateless: each POST gets its own
 * Server + transport, no session is kept between requests).
 *
 * Auth: an OAuth access token from the admin dashboard sign-in (McpAuthGuard).
 */
@Controller('mcp')
@UseGuards(McpAuthGuard)
export class McpController {
  private readonly logger = new Logger(McpController.name);

  constructor(private readonly mcpDbService: McpDbService) {}

  @Post()
  async handlePost(
    @Req() req: McpRequest,
    @Res() res: Response,
  ): Promise<void> {
    const userAgent = req.headers['user-agent'];
    // McpAuthGuard always sets mcpAdmin; createServer throws (503) when the DB side isn't ready
    const server = await this.mcpDbService.createServer(req.mcpAdmin!, {
      ipAddress: req.ip,
      userAgent:
        typeof userAgent === 'string' ? userAgent.slice(0, 500) : undefined,
    });
    try {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      this.logger.error(`Error handling MCP request: ${String(err)}`);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    }
  }

  @Get()
  handleGet(@Res() res: Response): void {
    res.status(405).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed (stateless server, no SSE stream).',
      },
      id: null,
    });
  }

  @Delete()
  handleDelete(@Res() res: Response): void {
    res.status(405).json({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed (stateless server, no sessions).',
      },
      id: null,
    });
  }
}

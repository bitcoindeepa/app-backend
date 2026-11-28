import { Controller, Get, Header, Res } from '@nestjs/common';
import type { Response } from 'express';
import { BRAND_ICON_PNG } from './brand-icon';

/** Public: the app icon, for browsers, Google's favicon service and MCP clients. */
@Controller()
export class BrandController {
  @Get(['icon.png', 'favicon.ico'])
  @Header('Content-Type', 'image/png')
  @Header('Cache-Control', 'public, max-age=86400')
  @Header('Cross-Origin-Resource-Policy', 'cross-origin')
  icon(@Res() res: Response): void {
    res.send(BRAND_ICON_PNG);
  }
}

import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { BrandModule } from './brand.module';
import { BRAND_ICON_PNG } from './brand-icon';

describe('BrandController', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [BrandModule],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(() => app.close());

  it.each(['/icon.png', '/favicon.ico'])(
    'serves the app icon at %s',
    async (path) => {
      const res = await request(app.getHttpServer()).get(path).expect(200);
      expect(res.headers['content-type']).toMatch(/^image\/png/);
      expect(Buffer.compare(res.body as Buffer, BRAND_ICON_PNG)).toBe(0);
    },
  );

  it('is a 256x256 PNG', () => {
    expect(BRAND_ICON_PNG.subarray(1, 4).toString()).toBe('PNG');
    expect(BRAND_ICON_PNG.readUInt32BE(16)).toBe(256);
    expect(BRAND_ICON_PNG.readUInt32BE(20)).toBe(256);
  });
});

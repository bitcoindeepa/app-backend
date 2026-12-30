import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { PriceController } from './price.controller';
import { BitcoinPriceService } from './bitcoin-price.service';

describe('PriceController', () => {
  let app: INestApplication;
  const getBtcLkrRate = jest.fn();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [PriceController],
      providers: [
        { provide: BitcoinPriceService, useValue: { getBtcLkrRate } },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterEach(() => getBtcLkrRate.mockReset());
  afterAll(() => app.close());

  it('serves the live BTC/LKR and its parts without auth', async () => {
    getBtcLkrRate.mockResolvedValue({
      btcLkr: 21_450_000,
      btcUsd: 65_000,
      usdtLkr: 330,
    });
    const res = await request(app.getHttpServer()).get('/price').expect(200);
    expect(res.body).toEqual({
      btcLkr: 21_450_000,
      btcUsd: 65_000,
      usdtLkr: 330,
    });
    expect(res.headers['cache-control']).toBe('public, max-age=30');
  });

  it('answers 503, uncached, while the price is down', async () => {
    getBtcLkrRate.mockResolvedValue(null);
    const res = await request(app.getHttpServer()).get('/price').expect(503);
    expect(res.headers['cache-control']).toBeUndefined();
  });
});

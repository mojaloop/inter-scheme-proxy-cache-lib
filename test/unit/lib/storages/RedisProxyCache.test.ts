/*****
 License
 --------------
 Copyright © 2020-2025 Mojaloop Foundation
 The Mojaloop files are made available by the Mojaloop Foundation under the Apache License, Version 2.0 (the "License") and you may not use these files except in compliance with the License. You may obtain a copy of the License at

 http://www.apache.org/licenses/LICENSE-2.0

 Unless required by applicable law or agreed to in writing, the Mojaloop files are distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the License for the specific language governing permissions and limitations under the License.

 Contributors
 --------------
 This is the official list of the Mojaloop project contributors for this file.
 Names of the original copyright holders (individuals or organizations)
 should be listed with a '*' in the first column. People who have
 contributed from an organization can be listed under the organization
 that actually holds the copyright for their contributions (see the
 Mojaloop Foundation for an example). Those individuals should have
 their names indented and be marked with a '-'. Email address can be added
 optionally within square brackets <email>.

 * Mojaloop Foundation
 - Name Surname <name.surname@mojaloop.io>

 * Eugen Klymniuk <eugen.klymniuk@infitx.com>
 --------------
 **********/

import { IoRedisMock } from '../../mocks';
jest.mock('ioredis', () => IoRedisMock);

import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { createProxyCache, IProxyCache, STORAGE_TYPES } from '../../../../src/index';
import { RedisProxyCache } from '#src/lib/storages';
import { ValidationError } from '#src/lib/errors';

import * as useCases from '#test/useCases';
import * as fixtures from '#test/fixtures';
import * as testUtils from '#test/utils';

const redisProxyConfig = fixtures.redisProxyConfigDto();

describe('RedisProxyCache Tests -->', () => {
  const redisClient = new IoRedisMock(redisProxyConfig);

  let proxyCache: IProxyCache;
  let anotherProxyCache: IProxyCache;

  beforeAll(async () => {
    proxyCache = createProxyCache(STORAGE_TYPES.redis, redisProxyConfig);
    anotherProxyCache = createProxyCache(STORAGE_TYPES.redis, redisProxyConfig);

    // prettier-ignore
    await Promise.any([
      proxyCache.connect(),
      anotherProxyCache.connect(),
      redisClient.connect(),
    ]);
    expect(proxyCache.isConnected).toBe(true);
  });

  afterAll(async () => {
    // prettier-ignore
    await Promise.all([
      proxyCache?.disconnect(),
      anotherProxyCache.disconnect(),
      redisClient?.quit(),
    ]);
  });

  describe('Use cases Tests -->', () => {
    test('should add/get/remove dfspId to proxyMapping', async () => {
      const isPassed = await useCases.proxyMappingUseCase(proxyCache);
      expect(isPassed).toBe(true);
    });

    test('should detect final errorCallback response', async () => {
      const isPassed = await useCases.detectFinalErrorCallbackUseCase(proxyCache);
      expect(isPassed).toBe(true);
    });

    test('should process last error callback taking into account preceding success callback', async () => {
      const isPassed = await useCases.detectLastErrorCallbackWithPrecedingSuccessUseCase(proxyCache);
      expect(isPassed).toBe(true);
    });

    test('should check if ALS request is waiting for a callback', async () => {
      const isPassed = await useCases.checkIfAlsRequestWaitingForCallbackUseCase(proxyCache);
      expect(isPassed).toBe(true);
    });

    test('should process success ALS request', async () => {
      const isPassed = await useCases.processSuccessAlsResponseUseCase(proxyCache);
      expect(isPassed).toBe(true);
    });

    test('should set the same proxiesList only once', async () => {
      const isPassed = await useCases.setSendToProxiesListOnceUseCase(proxyCache);
      expect(isPassed).toBe(true);
    });

    test('should NOT set another proxiesList for the same ALS request (sourceId/type/partyId)', async () => {
      const isPassed = await useCases.notSetSendToProxiesListForTheSameAlsRequestUseCase(proxyCache);
      expect(isPassed).toBe(true);
    });

    test('should have shared db info for all connected instances', async () => {
      await useCases.shareDbInfoForAllConnectedInstances(proxyCache, anotherProxyCache);
    });
  });

  describe('setSendToProxiesList Method Tests -->', () => {
    test('should set proxiesList', async () => {
      const alsReq = fixtures.alsRequestDetailsDto();
      const proxyIds = ['proxy1', 'proxy2'];
      const isOk = await proxyCache.setSendToProxiesList(alsReq, proxyIds, 1);
      expect(isOk).toBe(true);
    });

    test('should set proxiesList with proper TTL', async () => {
      const alsReq = fixtures.alsRequestDetailsDto();
      const proxyIds = ['proxy1', 'proxy2'];
      const ttlSec = 1;
      const isOk = await proxyCache.setSendToProxiesList(alsReq, proxyIds, ttlSec);
      expect(isOk).toBe(true);

      const key = RedisProxyCache.formatAlsCacheKey(alsReq);
      let rawExistsResult = await redisClient.exists(key);
      expect(rawExistsResult).toBe(1);

      const expiryKey = RedisProxyCache.formatAlsCacheExpiryKey(alsReq);
      const rawTtlExistsResult = await redisClient.exists(expiryKey);
      expect(rawTtlExistsResult).toBe(1);

      await sleep(ttlSec * 1000);

      // ensure that key is not removed by Redis
      rawExistsResult = await redisClient.exists(key);
      expect(rawExistsResult).toBe(1);
    });

    test('should throw validation error if alsRequest is invalid', async () => {
      expect(() => {
        RedisProxyCache.formatAlsCacheKey({} as any);
      }).toThrow(ValidationError);
    });
  });

  describe('receivedSuccessResponse Method Tests -->', () => {
    test('should not delete sendToProxiesList on receivedSuccessResponse call', async () => {
      const alsReq = fixtures.alsRequestDetailsDto();
      const proxyIds = ['proxy1', 'proxy2'];
      const isSet = await proxyCache.setSendToProxiesList(alsReq, proxyIds, 2);
      expect(isSet).toBe(true);

      const key = RedisProxyCache.formatAlsCacheKey(alsReq);
      let rawExistsResult = await redisClient.exists(key);
      expect(rawExistsResult).toBe(1);

      const isOk = await proxyCache.receivedSuccessResponse(alsReq, 'proxy1');
      expect(isOk).toBe(true);

      rawExistsResult = await redisClient.exists(key);
      expect(rawExistsResult).toBe(1);
    });

    test('should process receivedSuccessResponse only once for the same proxyId', async () => {
      const alsReq = fixtures.alsRequestDetailsDto();
      const proxyId = 'proxy123';
      await proxyCache.setSendToProxiesList(alsReq, [proxyId], 2);

      let isOk = await proxyCache.receivedSuccessResponse(alsReq, proxyId);
      expect(isOk).toBe(true);

      isOk = await proxyCache.receivedSuccessResponse(alsReq, proxyId);
      expect(isOk).toBe(false);
    });
  });

  describe('addDfspIdToProxyMapping Method Tests -->', () => {
    test('should throw validation error if dfspId is invalid', async () => {
      // prettier-ignore
      await expect(() => proxyCache.addDfspIdToProxyMapping('', 'proxy1'))
        .rejects.toThrow(ValidationError);
    });
  });

  describe('processExpiredAlsKeys -->', () => {
    test('should process expired keys', async () => {
      await redisClient.flushall();

      const alsReq0 = fixtures.alsRequestDetailsDto();
      const proxyIds = [`proxy-1${testUtils.randomIntString()}`, `proxy-2${testUtils.randomIntString()}`];
      let isOk = await proxyCache.setSendToProxiesList(alsReq0, proxyIds, 2);
      expect(isOk).toBe(true);

      const alsReq1 = fixtures.alsRequestDetailsDto();
      isOk = await proxyCache.setSendToProxiesList(alsReq1, proxyIds, 2);
      expect(isOk).toBe(true);

      const mockCallback = jest.fn().mockReturnValue(Promise.resolve());
      const batchSize = 10;

      await sleep(2500);

      await proxyCache.processExpiredAlsKeys(mockCallback, batchSize);

      const key0 = RedisProxyCache.formatAlsCacheKey(alsReq0);
      const key1 = RedisProxyCache.formatAlsCacheKey(alsReq1);
      expect(mockCallback).toHaveBeenCalledTimes(2);
      expect(mockCallback).toHaveBeenCalledWith(key0);
      expect(mockCallback).toHaveBeenCalledWith(key1);
    });

    test('should process all keys even if a callback function throws an error', async () => {
      await redisClient.flushall();

      const alsReq0 = fixtures.alsRequestDetailsDto();
      const proxyIds = ['proxy1111', 'proxy2222'];
      let isOk = await proxyCache.setSendToProxiesList(alsReq0, proxyIds, 2);
      expect(isOk).toBe(true);

      const alsReq1 = fixtures.alsRequestDetailsDto();
      isOk = await proxyCache.setSendToProxiesList(alsReq1, proxyIds, 2);
      expect(isOk).toBe(true);

      const mockCallback = jest.fn().mockImplementation(() => Promise.reject(new Error('mock callback test error')));
      const batchSize = 10;

      await sleep(2500);

      await expect(proxyCache.processExpiredAlsKeys(mockCallback, batchSize)).resolves.toStrictEqual([undefined]);

      const key0 = RedisProxyCache.formatAlsCacheKey(alsReq0);
      const key1 = RedisProxyCache.formatAlsCacheKey(alsReq1);
      expect(mockCallback).toHaveBeenCalledTimes(2);
      expect(mockCallback).toHaveBeenCalledWith(key0);
      expect(mockCallback).toHaveBeenCalledWith(key1);

      const rawExistsResult = await redisClient.exists(key0);
      expect(rawExistsResult).toBe(0);

      const rawExistsResult1 = await redisClient.exists(key1);
      expect(rawExistsResult1).toBe(0);

      await redisClient.flushall();
    }, 100000000);
  });

  describe('runs over several batches -->', () => {
    const batchSize = 5;
    const setAlsKeys = (amount: number) =>
      Promise.all(
        Array.from({ length: amount }, (_, i) =>
          proxyCache.setSendToProxiesList({ sourceId: 'dfsp', type: 'MSISDN', partyId: `${i}` }, ['proxy1'], 0.001),
        ),
      );
    // The mocked SCAN misses keys when others are deleted meanwhile, Redis does not
    const scanInBatches = (() =>
      Readable.from(
        (async function* () {
          const keys = await redisClient.keys('*:expiresAt');
          while (keys.length) yield keys.splice(0, batchSize);
        })(),
      )) as never;
    const setGetPartiesKeys = (amount: number) =>
      Promise.all(
        Array.from({ length: amount }, (_, i) =>
          proxyCache.setProxyGetPartiesTimeout({ sourceId: 'dfsp', type: 'MSISDN', partyId: `${i}` }, 'proxy1', 0.001),
        ),
      );

    describe.each([
      ['processExpiredAlsKeys', setAlsKeys],
      ['processExpiredProxyGetPartiesKeys', setGetPartiesKeys],
    ] as const)('%s', (method, setKeys) => {
      beforeEach(async () => {
        await redisClient.flushall();
        await setKeys(12);
        await sleep(10);
        for (const cache of [proxyCache, anotherProxyCache]) {
          // @ts-expect-error TS2341: Property redisClient is private
          jest.spyOn(cache.redisClient, 'scanStream').mockImplementation(scanInBatches);
        }
      });

      afterEach(() => jest.restoreAllMocks());

      test('should finish every callback before it resolves', async () => {
        let done = 0;
        const callback = jest.fn(async () => {
          await sleep(20);
          done++;
        });
        await proxyCache[method](callback, batchSize);

        expect(done).toBe(12);
        expect(new Set(callback.mock.calls.flat()).size).toBe(12);
        await sleep(50);
        expect(callback).toHaveBeenCalledTimes(12);
      });

      test('should finish the other keys and nodes before it rejects with every error', async () => {
        const failures = [new Error('READONLY'), new Error('READONLY'), new Error('Connection is closed')];
        // @ts-expect-error TS2341: Property redisClient is private
        const client = proxyCache.redisClient as unknown as InstanceType<typeof IoRedisMock>;
        const scanOf = (keys: string[][]) => Readable.from(keys);
        const keys = await redisClient.keys('*:expiresAt');
        const nodes = jest
          .spyOn(RedisProxyCache.prototype as unknown as { redisNodes: unknown }, 'redisNodes', 'get')
          .mockReturnValue([
            { scanStream: () => scanOf([keys.slice(0, 5), keys.slice(5, 6)]) },
            { scanStream: () => scanOf([keys.slice(6, 9), keys.slice(9, 12)]) },
          ]);
        const originalDel = client.del.bind(client);
        const del = jest.spyOn(client, 'del').mockImplementation(((key: string) => {
          if (key === keys[0]) return Promise.reject(failures[0]);
          if (key === keys[1]) return Promise.reject(failures[1]);
          if (key === keys[10]) return Promise.reject(failures[2]);
          return originalDel(key);
        }) as never);
        let done = 0;
        const callback = jest.fn(async () => {
          await sleep(20);
          done++;
        });

        const error = await proxyCache[method](callback, batchSize).then(
          () => null,
          (err: unknown) => err,
        );
        const doneAtReject = done;
        nodes.mockRestore();
        del.mockRestore();

        expect(error).toBeInstanceOf(AggregateError);
        expect((error as AggregateError).errors).toEqual(failures);
        expect((error as AggregateError).message).toBe('READONLY; Connection is closed');
        expect(doneAtReject).toBe(3 + 3 + 2);
        await sleep(50);
        expect(done).toBe(doneAtReject);
      });

      test('should go on when a callback throws', async () => {
        const callback = jest.fn(() => {
          throw new Error('thrown, not rejected');
        });
        await proxyCache[method](callback, batchSize);
        expect(callback).toHaveBeenCalledTimes(12);
      });

      test('should call back once per key when two runs overlap', async () => {
        const callback = jest.fn(async () => sleep(5));
        await Promise.all([proxyCache[method](callback, batchSize), anotherProxyCache[method](callback, batchSize)]);
        expect(callback).toHaveBeenCalledTimes(12);
      });

      test('should leave a key alone whose time has not come', async () => {
        const [key] = await redisClient.keys('*:expiresAt');
        await redisClient.set(key!, Date.now() + 60_000);
        const callback = jest.fn(async () => {});
        await proxyCache[method](callback, batchSize);
        expect(callback).toHaveBeenCalledTimes(11);
        expect(await redisClient.keys('*:expiresAt')).toEqual([key]);
      });

      test('should end at once when aborted while the scan is not answered', async () => {
        const silentScan = () => new Readable({ objectMode: true, read() {} });
        // @ts-expect-error TS2341: Property redisClient is private
        const scan = jest.spyOn(proxyCache.redisClient, 'scanStream').mockImplementation(silentScan);
        const stopping = new AbortController();
        const run = proxyCache[method](jest.fn(), batchSize, { signal: stopping.signal });
        await sleep(10);
        stopping.abort();
        await run;
        expect(scan).toHaveBeenCalledTimes(1);

        await proxyCache[method](jest.fn(), batchSize, { signal: stopping.signal });
        expect(scan).toHaveBeenCalledTimes(1);
        scan.mockRestore();
      });

      test('should finish the batch in progress and start no other once aborted', async () => {
        const stopping = new AbortController();
        let done = 0;
        const callback = jest.fn(async () => {
          stopping.abort();
          await sleep(20);
          done++;
        });
        await proxyCache[method](callback, batchSize, { signal: stopping.signal });

        const started = callback.mock.calls.length;
        expect(started).toBeGreaterThan(0);
        expect(started).toBeLessThan(12);
        expect(done).toBe(started);
        expect((await redisClient.keys('*:expiresAt')).length).toBe(12 - started);
      });

      test('should reject when the scan fails', async () => {
        const failure = new Error('scan failed');
        const failingScan = new Readable({
          objectMode: true,
          read() {
            this.destroy(failure);
          },
        });
        // @ts-expect-error TS2341: Property redisClient is private
        const scan = jest.spyOn(proxyCache.redisClient, 'scanStream').mockReturnValue(failingScan);
        await expect(proxyCache[method](jest.fn(), batchSize)).rejects.toThrow(failure);
        scan.mockRestore();
      });
    });
  });

  describe('expired requests with a success response -->', () => {
    const alsReq = { sourceId: 'dfsp', type: 'ALIAS', partyId: 'with:colon' };

    beforeEach(() => redisClient.flushall());

    test.each([
      ['no success response', ['proxy1'], 1],
      ['a success response', ['proxy1', 'proxy2'], 0],
    ])(
      'should be reported once when the last response comes during the run, after %s',
      async (_name, proxies, timeouts) => {
        await proxyCache.setSendToProxiesList(alsReq, proxies, 0.001);
        if (proxies.length > 1) await proxyCache.receivedSuccessResponse(alsReq, 'proxy2');
        await sleep(10);
        const callback = jest.fn(async () => {});
        // @ts-expect-error TS2341: Property redisClient is private
        const client = proxyCache.redisClient as unknown as InstanceType<typeof IoRedisMock>;
        const originalDel = client.del.bind(client);
        const del = jest.spyOn(client, 'del').mockImplementationOnce((async (key: string) => {
          await anotherProxyCache.processExpiredAlsKeys(callback, 10);
          return originalDel(key);
        }) as never);
        const isLast = await proxyCache.receivedErrorResponse(alsReq, 'proxy1');
        del.mockRestore();

        expect(callback).toHaveBeenCalledTimes(timeouts);
        expect(isLast).toBe(false);
        expect(await redisClient.keys('*')).toEqual([]);
      },
    );

    test('should delete its keys without a callback', async () => {
      await proxyCache.setSendToProxiesList(alsReq, ['proxy1', 'proxy2'], 0.001);
      expect(await proxyCache.receivedSuccessResponse(alsReq, 'proxy1')).toBe(true);
      await sleep(10);
      const callback = jest.fn(async () => {});
      await proxyCache.processExpiredAlsKeys(callback, 10);

      expect(callback).not.toHaveBeenCalled();
      expect(await redisClient.keys('*')).toEqual([]);
    });

    test('should not touch the list of a request that is being set again', async () => {
      await proxyCache.setSendToProxiesList(alsReq, ['proxy1'], 60);
      const expiryKey = RedisProxyCache.formatAlsCacheExpiryKey(alsReq);
      await redisClient.del(expiryKey);
      const scan = jest
        // @ts-expect-error TS2341: Property redisClient is private
        .spyOn(proxyCache.redisClient, 'scanStream')
        // @ts-expect-error TS2345: a plain Readable is enough here
        .mockReturnValue(Readable.from([[expiryKey]]));
      await proxyCache.processExpiredAlsKeys(jest.fn(), 1);
      scan.mockRestore();

      expect(await redisClient.keys('*')).toEqual([RedisProxyCache.formatAlsCacheKey(alsReq)]);
    });

    test('should skip a request whose last response came during the run', async () => {
      const first = { ...alsReq, partyId: 'first' };
      for (const request of [first, alsReq]) await proxyCache.setSendToProxiesList(request, ['proxy1'], 0.001);
      await sleep(10);
      const keys = [first, alsReq].map((request) => RedisProxyCache.formatAlsCacheExpiryKey(request));
      const scan = jest
        // @ts-expect-error TS2341: Property redisClient is private
        .spyOn(proxyCache.redisClient, 'scanStream')
        // @ts-expect-error TS2345: a plain Readable is enough here
        .mockReturnValue(Readable.from(keys.map((key) => [key])));
      const callback = jest.fn(async () => {
        await proxyCache.receivedErrorResponse(alsReq, 'proxy1');
      });
      await proxyCache.processExpiredAlsKeys(callback, 1);
      scan.mockRestore();

      expect(callback.mock.calls).toEqual([[RedisProxyCache.formatAlsCacheKey(first)]]);
    });
  });

  test.each(['sourceId', 'type', 'partyId'])('should refuse a request with an empty %s', async (field) => {
    const alsReq = { ...fixtures.alsRequestDetailsDto(), [field]: '' };
    await expect(proxyCache.setSendToProxiesList(alsReq, ['proxy1'], 1)).rejects.toThrow(ValidationError);
  });

  test('should keep the listeners of the client on disconnect', async () => {
    const cache = createProxyCache(STORAGE_TYPES.redis, redisProxyConfig);
    await cache.connect();
    const onClose = jest.fn();
    // @ts-expect-error TS2341: Property redisClient is private
    const { redisClient: client } = cache;
    client.on('close', onClose);
    await cache.disconnect();
    client.emit('close');
    expect(onClose).toHaveBeenCalled();
  });

  test('should have healthCheck method', async () => {
    const isOk = await proxyCache.healthCheck();
    expect(isOk).toBe(true);
  });
});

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
import { once } from 'node:events';
import { env } from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import Redis, { Cluster } from 'ioredis';
import { createProxyCache, IProxyCache, STORAGE_TYPES } from '#src/index';
import { logger } from '#src/utils';

import * as useCases from '#test/useCases';
import * as fixtures from '#test/fixtures';

const port = parseInt(env.REDIS_STANDALONE_PORT || '');
const portCluster = parseInt(env.REDIS_CLUSTER_PORT || '');
// use convict for dealing with evironment variables

const redisProxyConfig = fixtures.redisProxyConfigDto({ port });
const redisClusterProxyConfig = fixtures.redisClusterProxyConfigDto({
  cluster: [{ host: 'localhost', port: portCluster }],
});
logger.info('redis proxyConfigs', { redisClusterProxyConfig, redisProxyConfig });

describe('RedisProxyCache Integration Tests -->', () => {
  const runUseCases = (proxyCache: IProxyCache, anotherProxyCache: IProxyCache) => {
    beforeAll(async () => {
      await Promise.all([proxyCache.connect(), anotherProxyCache.connect()]);
    });

    afterAll(async () => {
      await Promise.all([proxyCache.disconnect(), anotherProxyCache.disconnect()]);
    });

    test('should perform proxyMapping use case', async () => {
      await useCases.proxyMappingUseCase(proxyCache);
    });

    test('should detect the final ALS error callback', async () => {
      await useCases.detectFinalErrorCallbackUseCase(proxyCache);
    });

    test('should process last error callback taking into account preceding success callback', async () => {
      await useCases.detectLastErrorCallbackWithPrecedingSuccessUseCase(proxyCache);
    });

    test('should process success ALS request', async () => {
      await useCases.processSuccessAlsResponseUseCase(proxyCache);
    });

    test('should check if ALS request waiting for a callback 11', async () => {
      await useCases.checkIfAlsRequestWaitingForCallbackUseCase(proxyCache);
    });

    test('should save only the first alsRequest', async () => {
      await useCases.setSendToProxiesListOnceUseCase(proxyCache);
    });

    test('should process expired ALS keys', async () => {
      await useCases.processExpiredAlsKeysUseCase(proxyCache);
    }, 8_000);

    test('should process every expired ALS key over several batches, and stop between them', async () => {
      await useCases.processExpiredAlsKeysInBatchesUseCase(proxyCache);
    }, 8_000);

    test('should have shared db info for all connected instances', async () => {
      await useCases.shareDbInfoForAllConnectedInstances(proxyCache, anotherProxyCache);
    });

    test('should have healthCheck method', async () => {
      const isOk = await proxyCache.healthCheck();
      expect(isOk).toBe(true);
    });
  };

  const runDisturbedRuns = (createCache: () => IProxyCache, redisClient: Redis | Cluster) => {
    const amount = 300;
    const batchSize = 10;
    let proxyCache: IProxyCache;
    let masters: Redis[];

    beforeAll(async () => {
      if (redisClient.status !== 'ready') await once(redisClient, 'ready');
      masters = redisClient instanceof Cluster ? redisClient.nodes('master') : [redisClient];
    });

    afterAll(() => redisClient.quit());

    const trackedCallback = (onStarted: (started: number) => unknown = () => {}) => {
      const calls = { started: [] as string[], done: 0 };
      const callback = async (key: string) => {
        calls.started.push(key);
        await onStarted(calls.started.length);
        await sleep(20);
        calls.done++;
      };
      return { calls, callback };
    };

    const settled = (run: Promise<unknown>) =>
      run.then(
        () => 'resolved',
        () => 'rejected',
      );

    describe.each(['processExpiredAlsKeys', 'processExpiredProxyGetPartiesKeys'] as const)('%s', (method) => {
      beforeEach(async () => {
        await Promise.all(masters.map((master) => master.flushall()));
        proxyCache = createCache();
        await proxyCache.connect();
        await Promise.all(
          Array.from({ length: amount }, (_, i) => {
            const alsReq = { sourceId: 'dfsp', type: 'MSISDN', partyId: `${i}` };
            return method === 'processExpiredAlsKeys'
              ? proxyCache.setSendToProxiesList(alsReq, ['proxy1'], 0.001)
              : proxyCache.setProxyGetPartiesTimeout(alsReq, 'proxy1', 0.001);
          }),
        );
        await sleep(10);
      });

      afterEach(async () => {
        if (proxyCache.isConnected) await proxyCache.disconnect();
      });

      test('should call back once for every key, also when two runs overlap', async () => {
        const { calls, callback } = trackedCallback();
        await Promise.all([proxyCache[method](callback, batchSize), proxyCache[method](callback, batchSize)]);

        expect(calls.done).toBe(amount);
        expect(new Set(calls.started).size).toBe(amount);
        const keysLeft = await Promise.all(masters.map((master) => master.dbsize()));
        expect(Math.max(...keysLeft)).toBe(0);
      });

      test('should finish what it started before it rejects, when a node refuses writes', async () => {
        const { calls, callback } = trackedCallback(async (started) => {
          if (started === batchSize) await masters[0]!.config('SET', 'min-replicas-to-write', 9);
        });
        const outcome = await settled(proxyCache[method](callback, batchSize)).finally(() =>
          masters[0]!.config('SET', 'min-replicas-to-write', 0),
        );
        const doneAtReject = calls.done;

        expect(outcome).toBe('rejected');
        expect(doneAtReject).toBe(calls.started.length);
        await sleep(200);
        expect(calls.started.length).toBe(doneAtReject);
      });

      test('should finish what it started before it rejects, when the client disconnects', async () => {
        let disconnected: Promise<boolean> | undefined;
        const { calls, callback } = trackedCallback((started) => {
          if (started === batchSize) disconnected = proxyCache.disconnect();
        });
        const outcome = await settled(proxyCache[method](callback, batchSize));

        expect(outcome).toBe('rejected');
        expect(calls.done).toBe(calls.started.length);
        expect(await disconnected).toBe(true);
      });

      test('should end at once when aborted while no node answers', async () => {
        const pauseMs = 1_000;
        await Promise.all(masters.map((master) => master.client('PAUSE', pauseMs)));
        const start = Date.now();
        const stopping = new AbortController();
        const { calls, callback } = trackedCallback();
        const run = proxyCache[method](callback, batchSize, { signal: stopping.signal });
        await sleep(50);
        stopping.abort();
        await run;

        expect(Date.now() - start).toBeLessThan(pauseMs / 2);
        await sleep(pauseMs);
        expect(calls.started).toEqual([]);
      });
    });

    test('should report each request once when the last responses come during the run', async () => {
      await Promise.all(masters.map((master) => master.flushall()));
      const [service, handler] = [createCache(), createCache()];
      await Promise.all([service.connect(), handler.connect()]);
      const requests = Array.from({ length: amount }, (_, i) => ({
        sourceId: 'dfsp',
        type: 'MSISDN',
        partyId: `${i}`,
      }));
      const withSuccess = requests.slice(amount / 2);
      await Promise.all(requests.map((alsReq) => service.setSendToProxiesList(alsReq, ['proxy1', 'proxy2'], 0.001)));
      await Promise.all(withSuccess.map((alsReq) => service.receivedSuccessResponse(alsReq, 'proxy1')));
      await Promise.all(requests.slice(0, amount / 2).map((alsReq) => service.receivedErrorResponse(alsReq, 'proxy1')));

      const reported: string[] = [];
      const [lastResponses] = await Promise.all([
        Promise.all(requests.map((alsReq) => service.receivedErrorResponse(alsReq, 'proxy2'))),
        handler.processExpiredAlsKeys(async (key) => {
          reported.push(key.split(':')[3]!);
        }, batchSize),
      ]);
      reported.push(...requests.filter((_, i) => lastResponses[i]).map(({ partyId }) => partyId));
      await Promise.all([service.disconnect(), handler.disconnect()]);

      expect(reported.map(Number).sort((a, b) => a - b)).toEqual(Array.from({ length: amount / 2 }, (_, i) => i));
      const keysLeft = await Promise.all(masters.map((master) => master.dbsize()));
      expect(Math.max(...keysLeft)).toBe(0);
    });
  };

  describe('Use Cases Tests with redis cluster -->', () => {
    const createCache = () => createProxyCache(STORAGE_TYPES.redisCluster, redisClusterProxyConfig);
    runUseCases(createCache(), createCache());
    runDisturbedRuns(createCache, new Cluster(redisClusterProxyConfig.cluster));
  });

  describe('Use Cases Tests with standalone redis -->', () => {
    const createCache = () => createProxyCache(STORAGE_TYPES.redis, redisProxyConfig);
    runUseCases(createCache(), createCache());
    runDisturbedRuns(createCache, new Redis(port));
  });
});

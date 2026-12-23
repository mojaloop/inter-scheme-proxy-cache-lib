import { addAbortSignal } from 'node:stream';
import Redis, { Cluster, ClusterOptions } from 'ioredis';

import * as validation from '../../validation';
import config from '../../config';
import { logger } from '../../utils';
import {
  IProxyCache,
  RedisProxyCacheConfig,
  RedisClusterProxyCacheConfig,
  RedisConnectionStatus,
  IsLastFailure,
  AlsRequestDetails,
  ILogger,
  ProcessExpiryKeyCallback,
  ProcessKeysOptions,
  ProcessNodeStreamSingleKeyCallback,
} from '../../types';
import { REDIS_KEYS_PREFIXES, REDIS_SUCCESS, REDIS_IS_CONNECTED_STATUSES } from './constants';

type RedisClient = Redis | Cluster;
type RedisConfig = RedisProxyCacheConfig | RedisClusterProxyCacheConfig;
type ScanOptions = ProcessKeysOptions & {
  pattern: string;
  batchSize: number;
};

const isClusterConfig = (config: RedisConfig, isCluster: boolean): config is RedisClusterProxyCacheConfig => isCluster;

const ABORTED_BY_SIGNAL = 'ABORT_ERR';

const allDone = async <T>(jobs: Promise<T>[]): Promise<T[]> => {
  const results = await Promise.allSettled(jobs);
  const errors = results
    .flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
    .flatMap((error) => (error instanceof AggregateError ? error.errors : [error]));
  if (errors.length > 1) {
    throw new AggregateError(errors, [...new Set(errors.map((error) => error?.message))].join('; '));
  }
  return Promise.all(jobs);
};

export class RedisProxyCache implements IProxyCache {
  private readonly redisClient: RedisClient;
  private readonly log: ILogger;
  private readonly defaultTtlSec = config.get('defaultTtlSec');
  private readonly isCluster: boolean = false;

  constructor(
    private readonly proxyConfig: RedisConfig,
    isCluster: boolean = false,
  ) {
    isClusterConfig(proxyConfig, isCluster);
    this.isCluster = isCluster;
    this.log = logger.child({ component: this.constructor.name });
    this.redisClient = this.createRedisClient();
  }

  protected get redisNodes() {
    // prettier-ignore
    return this.isCluster
      ? (this.redisClient as Cluster).nodes('master')
      : [this.redisClient as Redis];
  }

  async addDfspIdToProxyMapping(dfspId: string, proxyId: string): Promise<boolean> {
    const key = RedisProxyCache.formatDfspCacheKey(dfspId);
    const response = await this.redisClient.set(key, proxyId);
    const isAdded = response === REDIS_SUCCESS;
    this.log.debug('proxyMapping is added', { key, proxyId, isAdded });
    return isAdded;
  }

  async lookupProxyByDfspId(dfspId: string): Promise<string | null> {
    const key = RedisProxyCache.formatDfspCacheKey(dfspId);
    const proxyId = await this.redisClient.get(key);
    this.log.debug('lookupProxyByDfspId is done', { key, proxyId });
    return proxyId;
  }

  async removeDfspIdFromProxyMapping(dfspId: string): Promise<boolean> {
    const key = RedisProxyCache.formatDfspCacheKey(dfspId);
    const result = await this.redisClient.del(key);
    const isRemoved = result === 1;
    this.log.debug('proxyMapping is removed', { key, isRemoved, result });
    return isRemoved;
  }

  async removeProxyGetPartiesTimeout(alsReq: AlsRequestDetails, proxyId: string): Promise<boolean> {
    const key = RedisProxyCache.formatProxyGetPartiesExpiryKey(alsReq, proxyId);
    const result = await this.redisClient.del(key);
    this.log.debug('removeProxyGetPartiesTimeout is done', { result, key });
    return result > 0;
  }

  async setProxyGetPartiesTimeout(
    alsReq: AlsRequestDetails,
    proxyId: string,
    ttlSec: number = this.defaultTtlSec,
  ): Promise<boolean> {
    const key = RedisProxyCache.formatProxyGetPartiesExpiryKey(alsReq, proxyId);
    const expiryTime = this.calculateExpiryTimestampInMs(ttlSec);
    const result = await this.redisClient.set(key, expiryTime);
    this.log.verbose('setProxyGetPartiesTimeout is done', { result, key, expiryTime });
    return result === REDIS_SUCCESS;
  }

  async setSendToProxiesList(alsReq: AlsRequestDetails, proxyIds: string[], ttlSec: number): Promise<boolean> {
    const key = RedisProxyCache.formatAlsCacheKey(alsReq);
    const expiryKey = RedisProxyCache.formatAlsCacheExpiryKey(alsReq);

    const isExists = await this.redisClient.exists(key);
    if (isExists) {
      this.log.warn('sendToProxiesList already exists', { key });
      return false;
    }

    const uniqueProxyIds = [...new Set(proxyIds)];
    const expiryTime = this.calculateExpiryTimestampInMs(ttlSec);
    let isOk;

    if (this.isCluster) {
      // pipeline is not supported in cluster mode for multi-key operations
      const [addedCount, expirySetResult] = await Promise.all([
        this.redisClient.sadd(key, uniqueProxyIds),
        this.redisClient.set(expiryKey, expiryTime),
      ]);
      isOk = addedCount === uniqueProxyIds.length && expirySetResult === REDIS_SUCCESS;
    } else {
      const [addedCount] = await this.executePipeline([
        ['sadd', key, ...uniqueProxyIds],
        ['set', expiryKey, expiryTime],
      ]);
      isOk = addedCount === uniqueProxyIds.length;
    }

    this.log.verbose('setSendToProxiesList is done', { isOk, key, uniqueProxyIds, expiryTime });
    return isOk;
  }

  async receivedSuccessResponse(alsReq: AlsRequestDetails, proxyId: string): Promise<boolean> {
    const isPending = await this.isPendingCallback(alsReq, proxyId);
    if (!isPending) {
      this.log.verbose('receivedSuccessResponse is skipped (not ISDf)', { isPending, alsReq, proxyId });
      return false;
    }

    const isSet = await this.storeSuccessAlsResponse(alsReq, proxyId);
    const { isLast } = await this.isLastCallback(alsReq, proxyId);

    this.log.info('receivedSuccessResponse is done', { isLast, isSet, alsReq, proxyId });
    return isSet;
  }

  async receivedErrorResponse(alsReq: AlsRequestDetails, proxyId: string): Promise<IsLastFailure> {
    const { isLast, card, hadSuccess } = await this.isLastCallback(alsReq, proxyId);
    const isLastWithoutSuccess = isLast && !hadSuccess;
    this.log.info('receivedErrorResponse is done', { isLast, isLastWithoutSuccess, alsReq, card, proxyId });
    return isLastWithoutSuccess;
  }

  async isPendingCallback(alsReq: AlsRequestDetails, proxyId: string = ''): Promise<boolean> {
    if (!proxyId) return false;
    const key = RedisProxyCache.formatAlsCacheKey(alsReq);
    const isMember = await this.redisClient.sismember(key, proxyId);
    this.log.verbose('isPendingCallback for alsReq is done', { key, isMember, proxyId });
    return isMember === 1;
  }

  async processExpiredAlsKeys(
    callbackFn: ProcessExpiryKeyCallback,
    batchSize: number,
    { signal }: ProcessKeysOptions = {},
  ): Promise<unknown> {
    const pattern = RedisProxyCache.formatAlsCacheExpiryKey({ sourceId: '*', type: '*', partyId: '*' });

    return this.processKeys({ pattern, batchSize, signal }, (key) => this.processExpiryKey(key, callbackFn));
  }

  async processExpiredProxyGetPartiesKeys(
    customFn: ProcessNodeStreamSingleKeyCallback,
    batchSize: number,
    { signal }: ProcessKeysOptions = {},
  ): Promise<unknown> {
    const pattern = RedisProxyCache.formatProxyGetPartiesExpiryKey({ sourceId: '*', type: '*', partyId: '*' }, '*');

    return this.processKeys({ pattern, batchSize, signal }, async (key) => {
      if (!(await this.isExpired(key)) || !(await this.claimExpired(key))) return;
      await this.reportExpired(key, customFn);
      this.log.verbose('processExpiredProxyGetPartiesKeys is done', { key });
    });
  }

  async connect(): Promise<RedisConnectionStatus> {
    if (this.isConnected) {
      const { status } = this.redisClient;
      this.log.warn('proxyCache is already connected', { status });
      return status;
    }
    await this.redisClient.connect();
    const { status } = this.redisClient;
    this.log.info('proxyCache is connected', { status });
    return status;
  }

  async disconnect(): Promise<boolean> {
    const response = await this.redisClient.quit();
    const isDisconnected = response === REDIS_SUCCESS;
    this.log.info('proxyCache is disconnected', { isDisconnected, response });
    return isDisconnected;
  }

  async healthCheck(): Promise<boolean> {
    try {
      const response = await this.redisClient.ping();
      const isHealthy = response === 'PONG';
      this.log.debug('healthCheck ping response', { isHealthy, response });
      return isHealthy;
    } catch (err: unknown) {
      this.log.warn('healthCheck error', err);
      return false;
    }
  }

  get isConnected(): boolean {
    const isConnected = REDIS_IS_CONNECTED_STATUSES.includes(this.redisClient.status);
    this.log.debug('isConnected', { isConnected });
    return isConnected;
  }

  private createRedisClient() {
    this.proxyConfig.lazyConnect ??= true;
    // prettier-ignore
    const redisClient = isClusterConfig(this.proxyConfig, this.isCluster)
      ? this.createClusterClient(this.proxyConfig)
      : new Redis(this.proxyConfig);

    this.addEventListeners(redisClient);
    return redisClient;
  }

  private createClusterClient({ cluster, ...options }: RedisClusterProxyCacheConfig & ClusterOptions) {
    const { username, password, commandTimeout, redisOptions } = options;
    return new Cluster(cluster, {
      ...options,
      redisOptions: { username, password, commandTimeout, ...redisOptions },
    });
  }

  private addEventListeners(redisClient: RedisClient) {
    const { log } = this;
    // prettier-ignore
    redisClient
      .on('error', (err) => { log.error('redis connection error', err); })
      .on('close', () => { log.info('redis connection closed'); })
      .on('end', () => { log.warn('redis connection ended'); })
      .on('reconnecting', (ms: number) => { log.info('redis connection reconnecting', { ms }); })
      .on('connect', () => { log.verbose('redis connection is established'); })
      .on('ready', () => { log.verbose('redis connection is ready'); });
  }

  private async executePipeline(commands: [string, ...any[]][]): Promise<unknown[]> {
    const pipeline = this.redisClient.pipeline();

    commands.forEach(([command, ...args]) => {
      // @ts-expect-error TS7052: Element implicitly has an any type because type ChainableCommander has no index signature
      if (typeof pipeline[command] === 'function') pipeline[command](...args);
      else this.log.warn('unknown redis command', { command, args });
    });

    try {
      const results = await pipeline.exec();
      if (!results) {
        throw new Error('no results from pipeline.exec()');
      }
      return results.map((result, index) => {
        if (result[0]) {
          const errMessage = `error in command ${index + 1}: ${result[0].message}`;
          this.log.warn(errMessage, result[0]);
          // think, if we need to "undo" successful commands, if they finished before the error
          throw new Error(errMessage);
        }
        return result[1];
      });
    } catch (error: unknown) {
      this.log.error('pipeline execution failed', error);
      return [];
    }
  }

  private async processKeys(options: ScanOptions, processKey: ProcessNodeStreamSingleKeyCallback): Promise<void[]> {
    return allDone(this.redisNodes.map((node) => this.processNodeKeys(node, options, processKey)));
  }

  private async processNodeKeys(
    node: Redis,
    { pattern: match, batchSize: count, signal }: ScanOptions,
    processKey: ProcessNodeStreamSingleKeyCallback,
  ): Promise<void> {
    if (signal?.aborted) return;
    const scan = node.scanStream({ match, count });
    if (signal) addAbortSignal(signal, scan);
    try {
      for await (const keys of scan) await allDone(keys.map(processKey));
    } catch (error: unknown) {
      if ((error as { code?: string } | null)?.code !== ABORTED_BY_SIGNAL) throw error;
    }
  }

  private async processExpiryKey(expiryKey: string, callbackFn: ProcessExpiryKeyCallback): Promise<void> {
    if (!(await this.isExpired(expiryKey))) return;

    const actualKey = expiryKey.replace(':expiresAt', '');
    const successKey = `${actualKey}:success`;
    const proxyId = await this.redisClient.get(successKey);
    // Before the claim, so that the next run finds the request again if this fails
    await this.redisClient.del(actualKey);
    if (!(await this.claimExpired(expiryKey))) return;

    if (proxyId) {
      this.log.info('expired ALS request has success callback', { expiryKey, proxyId });
      await this.redisClient.del(successKey);
    } else {
      await this.reportExpired(expiryKey, callbackFn);
    }
  }

  private async isExpired(expiryKey: string): Promise<boolean> {
    const expiresAt = await this.redisClient.get(expiryKey);
    return expiresAt !== null && Number(expiresAt) < Date.now();
  }

  private async claimExpired(expiryKey: string): Promise<boolean> {
    return (await this.redisClient.del(expiryKey)) === 1;
  }

  private async reportExpired(expiryKey: string, callbackFn: ProcessNodeStreamSingleKeyCallback): Promise<void> {
    try {
      await callbackFn(expiryKey.replace(':expiresAt', ''));
    } catch (error: unknown) {
      this.log.warn(`error in the callback for expired key ${expiryKey}: `, error);
    }
  }

  private async storeSuccessAlsResponse(alsReq: AlsRequestDetails, proxyId: string): Promise<boolean> {
    const key = RedisProxyCache.formatAlsCacheSuccessKey(alsReq);
    const response = await this.redisClient.set(key, proxyId);
    const isSet = response === REDIS_SUCCESS;
    this.log.info('storeSuccessAlsResponse is done', { key, proxyId, isSet });
    return isSet;
  }

  // prettier-ignore
  private async isLastCallback(alsReq: AlsRequestDetails, proxyId: string): Promise<{
    isLast: boolean;
    key: string;
    card: unknown; // cardinality (number of elements) of the set
    hadSuccess: boolean; // if success callback was received during the inter-scheme discovery flow
  }> {
    const key = RedisProxyCache.formatAlsCacheKey(alsReq);

    const [delCount, card] = await this.executePipeline([
      ['srem', key, proxyId],
      ['scard', key],
    ]);

    const isLast = delCount === 1 && card === 0;
    let hadSuccess = false;

    if (isLast) {
      // First, a run over the expired keys skips a request without its expiry key
      const delExpiryCount = await this.redisClient.del(RedisProxyCache.formatAlsCacheExpiryKey(alsReq));
      const [delKeyCount, delSuccessCount] = await Promise.all([
        this.redisClient.del(key),
        this.redisClient.del(RedisProxyCache.formatAlsCacheSuccessKey(alsReq)),
      ]);
      this.log.verbose('received last callback, keys were deleted', { delKeyCount, delExpiryCount, delSuccessCount });
      hadSuccess = delSuccessCount === 1;
    }

    const result = {
      isLast, hadSuccess, key, card,
    }
    this.log.info('isLastCallback is done:', result);
    return result;
  }

  private calculateExpiryTimestampInMs(ttlSec: number = this.defaultTtlSec): number {
    if (typeof ttlSec === 'number' && ttlSec > 0) {
      return Date.now() + ttlSec * 1000;
    }
    throw new Error(`Invalid TTL value: ${ttlSec}. Expected a positive number`);
  }

  static formatAlsCacheKey(alsReq: AlsRequestDetails): string {
    validation.validateAlsRequestDetails(alsReq);
    return `${REDIS_KEYS_PREFIXES.als}:${alsReq.sourceId}:${alsReq.type}:${alsReq.partyId}`;
  }

  static formatAlsCacheExpiryKey(alsReq: AlsRequestDetails): string {
    return `${RedisProxyCache.formatAlsCacheKey(alsReq)}:expiresAt`;
  }

  static formatAlsCacheSuccessKey(alsReq: AlsRequestDetails): string {
    return `${RedisProxyCache.formatAlsCacheKey(alsReq)}:success`;
  }

  static formatProxyGetPartiesExpiryKey(alsReq: AlsRequestDetails, proxyId: string): string {
    return `${REDIS_KEYS_PREFIXES.getParties}:${proxyId}:${alsReq.sourceId}:${alsReq.type}:${alsReq.partyId}:expiresAt`;
  }

  static formatDfspCacheKey(dfspId: string): string {
    validation.validateDfspId(dfspId);
    return `${REDIS_KEYS_PREFIXES.dfsp}:${dfspId}`;
  }
}

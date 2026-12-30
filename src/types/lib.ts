import { Redis, Cluster } from 'ioredis';
import { storageTypeValues } from '../constants';
import { LogLevel, Prettify } from './utils';

export type StorageType = (typeof storageTypeValues)[number];

export interface IProxyCache {
  addDfspIdToProxyMapping: (dfspId: string, proxyId: string) => Promise<boolean>;
  lookupProxyByDfspId: (dfspId: string) => Promise<string | null>;
  removeDfspIdFromProxyMapping: (dfspId: string) => Promise<boolean>;
  removeProxyGetPartiesTimeout: (alsReq: AlsRequestDetails, proxyId: string) => Promise<boolean>;
  setProxyGetPartiesTimeout: (alsReq: AlsRequestDetails, proxyId: string, ttlSec?: number) => Promise<boolean>;

  /**
   *  Should be called if there's no party's DFSP from Oracle GET /participant/{ID} request,
   *   before sending discovery calls to all available proxies.
   */
  setSendToProxiesList: (alsRequest: AlsRequestDetails, proxyIds: string[], ttlSec: number) => Promise<boolean>;

  receivedSuccessResponse: (alsRequest: AlsRequestDetails, proxyId: string) => Promise<boolean>;

  /**
   *  Returns `true` if the last failed response is detected. In that case Parties error callback should be sent.
   *  Returns `false` when `processExpiredAlsKeys` has already taken the request as expired.
   */
  receivedErrorResponse: (alsRequest: AlsRequestDetails, proxyId: string) => Promise<IsLastFailure>;

  isPendingCallback: (alsRequest: AlsRequestDetails, proxyId: string) => Promise<boolean>;

  /**
   *  Calls back once for every expired ALS request without a success response, and deletes its keys.
   *
   *  Settles once every callback has finished. A callback that fails is logged only. When Redis fails, the run
   *  rejects with the error, or with an `AggregateError` of several.
   *
   *  An aborted `signal` stops the run after the batch in progress, the keys left are processed by the next run.
   *  A Redis node that does not answer is waited for, unless `commandTimeout` is set.
   */
  processExpiredAlsKeys: (
    callbackFn: ProcessExpiryKeyCallback,
    batchSize: number,
    options?: ProcessKeysOptions,
  ) => Promise<unknown>;
  /**
   *  Calls back once for every expired proxy getParties request, and deletes its key.
   *  Settles, rejects and stops like `processExpiredAlsKeys`.
   */
  processExpiredProxyGetPartiesKeys: (
    callbackFn: ProcessExpiryKeyCallback,
    batchSize: number,
    options?: ProcessKeysOptions,
  ) => Promise<unknown>;

  connect: () => Promise<RedisConnectionStatus>;
  disconnect: () => Promise<boolean>;
  healthCheck: () => Promise<boolean>;
  isConnected: boolean;
}

export type ProcessNodeStreamSingleKeyCallback = (key: string) => Promise<unknown>;
export type ProcessExpiryKeyCallback = (key: string) => Promise<void>;
export type ProcessKeysOptions = { signal?: AbortSignal };

export type PartyIdType = string; // todo: use enum for this type

export type AlsRequestDetails = {
  sourceId: string;
  type: PartyIdType;
  partyId: string;
};

export type IsLastFailure = boolean;

export type ProxyCacheFactory = (type: StorageType, proxyConfig: ProxyCacheConfig) => IProxyCache;
// todo: think about making proxyConfig optional, and assemble it using env vars if it wasn't passed

export type ProxyCacheConfig = RedisProxyCacheConfig | RedisClusterProxyCacheConfig | MySqlProxyCacheConfig;

export type RedisProxyCacheConfig = Prettify<BasicConnectionConfig & RedisOptions>;

export type RedisClusterProxyCacheConfig = Prettify<RedisClusterConnectionConfig & RedisClusterOptions>;

export type RedisClusterConnectionConfig = {
  cluster: BasicConnectionConfig[];
};

export type RedisOptions = {
  username?: string;
  password?: string;
  /** @defaultValue `true` */
  lazyConnect?: boolean;
  db?: number; // Defaults to 0
  /** Time in ms after which a command without an answer fails. There is no limit by default */
  commandTimeout?: number;
  // define all needed options here
};

export type RedisClusterOptions = RedisOptions;

export type RedisConnectionStatus = Redis['status'] | Cluster['status'];

/** **(!)**  _MySqlProxyCacheConfig_ is not supported yet */
// prettier-ignore
export type MySqlProxyCacheConfig = Prettify<BasicConnectionConfig & {
  database: string;
  user?: string;
  password?: string;
  // todo: add mySql-specific options
}>;

export type BasicConnectionConfig = {
  host: string;
  port: number;
};

export type LibConfig = {
  logLevel: LogLevel;
  /** @defaultValue `30sec` */
  defaultTtlSec: number;
};

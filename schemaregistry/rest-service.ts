import axios, { AxiosError, AxiosInstance, AxiosRequestConfig, AxiosResponse, CreateAxiosDefaults } from 'axios';
import { RestError } from './rest-error';
import axiosRetry from "axios-retry";
import { fullJitter, isRetriable, isSuccess, parseRetryAfter, retryAfterDelay } from './retry-helper';
import { version } from './package.json';
import {
  _BearerTokenProvider as BearerTokenProvider,
  _BearerTokenProviderBuilder as BearerTokenProviderBuilder
} from './oauth/bearer-token-provider';
import {
  _StaticTokenProviderBuilder as StaticTokenProviderBuilder
} from './oauth/static-token-provider';
import {
  _OAuthClientBuilder as OAuthClientBuilder,
} from './oauth/oauth-client';
import {
  _AzureIMDSOAuthClientBuilder as AzureIMDSOAuthClientBuilder,
} from './oauth/oauth-client-azure-imds';
/*
 * Confluent-Schema-Registry-TypeScript - Node.js wrapper for Confluent Schema Registry
 *
 * Copyright (c) 2024 Confluent, Inc.
 *
 * This software may be modified and distributed under the terms
 * of the MIT license.  See the LICENSE.txt file for details.
 */

export interface BasicAuthCredentials {
  credentialsSource: 'USER_INFO' | 'URL' | 'SASL_INHERIT',
  userInfo?: string,
  sasl?: SaslInfo
}

export interface SaslInfo {
  mechanism?: string,
  username: string,
  password: string
}

export interface BearerAuthCredentials {
  credentialsSource: 'STATIC_TOKEN' | 'OAUTHBEARER' | 'OAUTHBEARER_AZURE_IMDS',
  token?: string,
  issuerEndpointUrl?: string,
  issuerEndpointQuery?: string,
  clientId?: string,
  clientSecret?: string,
  scope?: string,
  logicalCluster?: string,
  identityPoolId?: string | string[],
}

export interface ClientConfig {
  baseURLs: string[],
  cacheCapacity?: number,
  cacheLatestTtlSecs?: number,
  isForward?: boolean,
  createAxiosDefaults?: CreateAxiosDefaults,
  basicAuthCredentials?: BasicAuthCredentials,
  bearerAuthCredentials?: BearerAuthCredentials,
  maxRetries?: number,
  retriesWaitMs?: number,
  // Also caps a wait requested by a Retry-After header
  retriesMaxWaitMs?: number,
}

const toBase64 = (str: string): string => Buffer.from(str).toString('base64');

// Axios error codes that represent client-side cancellation or request
// setup/configuration problems. These produce no HTTP response but retrying
// them is pointless, so they are excluded from the network-error retry path.
const NON_RETRIABLE_AXIOS_CODES = new Set<string>([
  'ERR_CANCELED',
  'ERR_INVALID_URL',
  'ERR_BAD_OPTION',
  'ERR_BAD_OPTION_VALUE',
  'ERR_DEPRECATED',
]);

// Error code reported when the response body does not carry one.
const UNKNOWN_ERROR_CODE = -1;

function retryAfterFrom(error: AxiosError): number | undefined {
  return parseRetryAfter(error.response?.headers?.['retry-after']);
}

/**
 * Convert an error response into a RestError, so that the HTTP status is always
 * available to callers - code that treats a 404 as "not registered yet", for
 * example. A body that is not in the Schema Registry format (an empty body, or a
 * response produced by a proxy rather than by Schema Registry) is still reported
 * with its status, rather than losing the status along with the body.
 */
function toRestError(error: AxiosError): RestError {
  const { status, data } = error.response!;
  const retryAfterMs = retryAfterFrom(error);
  if (data !== null && typeof data === 'object') {
    const { error_code: errorCode, message } = data as { error_code?: number, message?: string };
    if (errorCode !== undefined && message !== undefined) {
      return new RestError(message, status, errorCode, retryAfterMs);
    }
  }
  return new RestError(`Unknown error: ${error.message}`, status, UNKNOWN_ERROR_CODE, retryAfterMs);
}

export class RestService {
  private client: AxiosInstance;
  private baseURLs: string[];
  private bearerTokenProvider?: BearerTokenProvider;
  private bearerTokenInitialized: boolean = false;
  private static oauthBearerTokenProviderBuilders : Record<string, (bearerAuthCredentials: BearerAuthCredentials) => BearerTokenProviderBuilder> = {
    'STATIC_TOKEN': (credentials) => new StaticTokenProviderBuilder(credentials),
    'OAUTHBEARER': (credentials) => new OAuthClientBuilder(credentials),
    'OAUTHBEARER_AZURE_IMDS': (credentials) => new AzureIMDSOAuthClientBuilder(credentials)
  }

  constructor(baseURLs: string[], isForward?: boolean, axiosDefaults?: CreateAxiosDefaults,
              basicAuthCredentials?: BasicAuthCredentials, bearerAuthCredentials?: BearerAuthCredentials,
              maxRetries?: number, retriesWaitMs?: number, retriesMaxWaitMs?: number) {
    this.client = axios.create(axiosDefaults);
    axiosRetry(this.client, {
      retries: maxRetries ?? 3,
      retryDelay: (retryCount, error) => {
        const retryAfterMs = retryAfterFrom(error);
        // Zero or a past date would retry at once, so back off as usual
        if (retryAfterMs === undefined || retryAfterMs < 1) {
          return fullJitter(retriesWaitMs ?? 1000, retriesMaxWaitMs ?? 20000, retryCount - 1)
        }
        const delay = retryAfterDelay(retryAfterMs, retriesMaxWaitMs ?? 20000);
        // axios-retry deducts the time since lastRequestTime and the delay from the
        // timeout. Move lastRequestTime so that this delay doesn't count.
        const retryState = error.config?.['axios-retry'];
        if (retryState?.lastRequestTime) {
          retryState.lastRequestTime += delay;
        }
        return delay;
      },
      retryCondition: (error) => {
        // Only retry Axios errors; anything else (e.g. thrown from an
        // interceptor) is a programming error that should surface immediately.
        if (!axios.isAxiosError(error)) {
          return false;
        }
        // Don't retry client-side errors that can never succeed on a retry: an
        // intentionally cancelled request (AbortController / CancelToken) or a
        // request setup/configuration error (invalid URL/options, etc.). These
        // produce no HTTP response but are not network-level failures.
        if (error.code !== undefined && NON_RETRIABLE_AXIOS_CODES.has(error.code)) {
          return false;
        }
        // No HTTP response means the request failed at the network level before
        // a response was received (DNS failure, connection refused/reset,
        // timeout, TLS error, etc.). Retry these the same way the Java client
        // retries on IOException. This still retries request timeouts
        // (ECONNABORTED), which is intentional. Otherwise, retry only on
        // retriable HTTP status codes.
        if (!error.response) {
          return true;
        }
        return isRetriable(error.response.status);
      }
    });
    this.baseURLs = baseURLs;

    if (isForward) {
      this.setHeaders({ 'X-Forward': 'true' });
    }
    this.setHeaders({ 'Content-Type': 'application/vnd.schemaregistry.v1+json' });
    this.setHeaders({ 'Confluent-Accept-Unknown-Properties': 'true' });
    this.setHeaders({ 'Confluent-Client-Version': `javascript/${version}` });

    this.handleBasicAuth(basicAuthCredentials);
    this.handleBearerAuth(maxRetries ?? 2, retriesWaitMs ?? 1000, retriesMaxWaitMs ?? 20000, bearerAuthCredentials);
  }

  handleBasicAuth(basicAuthCredentials?: BasicAuthCredentials): void {
    if (basicAuthCredentials) {
      switch (basicAuthCredentials.credentialsSource) {
        case 'USER_INFO':
          if (!basicAuthCredentials.userInfo) {
            throw new Error('User info not provided');
          }
          this.setAuth(toBase64(basicAuthCredentials.userInfo!));
          break;
        case 'SASL_INHERIT':
          if (!basicAuthCredentials.sasl) {
            throw new Error('Sasl info not provided');
          }
          if (basicAuthCredentials.sasl.mechanism?.toUpperCase() === 'GSSAPI') {
            throw new Error('SASL_INHERIT support PLAIN and SCRAM SASL mechanisms only');
          }
          this.setAuth(toBase64(`${basicAuthCredentials.sasl.username}:${basicAuthCredentials.sasl.password}`));
          break;
        case 'URL':
          if (!basicAuthCredentials.userInfo) {
            throw new Error('User info not provided');
          }
          const basicAuthUrl = new URL(basicAuthCredentials.userInfo);
          this.setAuth(toBase64(`${basicAuthUrl.username}:${basicAuthUrl.password}`));
          break;
        default:
          throw new Error('Invalid basic auth credentials source');
      }
    }
  }

  handleBearerAuth(maxRetries: number,
    retriesWaitMs: number, retriesMaxWaitMs: number, bearerAuthCredentials?: BearerAuthCredentials): void {
    if (bearerAuthCredentials) {
      delete this.client.defaults.auth;
      delete this.client.defaults.headers.common['Authorization'];
      this.bearerTokenInitialized = false;

      if (!bearerAuthCredentials.logicalCluster) {
        throw new Error("Bearer auth header 'logicalCluster' not provided");
      }

      if (!(bearerAuthCredentials.credentialsSource in
            RestService.oauthBearerTokenProviderBuilders)) {
        throw new Error('Invalid bearer auth credentials source');
      }

      this.bearerTokenProvider = RestService.oauthBearerTokenProviderBuilders[
        bearerAuthCredentials.credentialsSource](bearerAuthCredentials).build(
          maxRetries, retriesWaitMs, retriesMaxWaitMs
        );

      this.setHeaders(this.bearerTokenProvider!.getAdditionalHeaders());
    }
  }

  async handleRequest<T>(
    url: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    data?: any, // eslint-disable-line @typescript-eslint/no-explicit-any
    config?: AxiosRequestConfig,
  ): Promise<AxiosResponse<T>> {

    if (this.bearerTokenProvider &&
        (!this.bearerTokenInitialized || this.bearerTokenProvider.tokenExpired())) {
      await this.setOAuthBearerToken();
      this.bearerTokenInitialized = true;
    }

    for (let i = 0; i < this.baseURLs.length; i++) {
      try {
        this.setBaseURL(this.baseURLs[i]);
        const response = await this.client.request<T>({
          url,
          method,
          data,
          ...config,
        })
        return response;
      } catch (error) {
        if (axios.isAxiosError(error) && error.response && !isSuccess(error.response.status)) {
          error = toRestError(error);
        }
        if (i === this.baseURLs.length - 1) {
          throw error;
        }
      }
    }

    throw new Error('Internal HTTP retry error'); // Should never reach here
  }

  setHeaders(headers: Record<string, string>): void {
    this.client.defaults.headers.common = { ...this.client.defaults.headers.common, ...headers }
  }

  setAuth(basicAuth?: string, bearerToken?: string): void {
    if (basicAuth) {
      this.client.defaults.headers.common['Authorization'] = `Basic ${basicAuth}`
    }

    if (bearerToken) {
      this.client.defaults.headers.common['Authorization'] = `Bearer ${bearerToken}`
    }
  }

  async setOAuthBearerToken(): Promise<void> {
    const bearerToken: string = await this.bearerTokenProvider!.getAccessToken();
    this.setAuth(undefined, bearerToken);
  }

  setTimeout(timeout: number): void {
    this.client.defaults.timeout = timeout
  }

  setBaseURL(baseUrl: string): void {
    this.client.defaults.baseURL = baseUrl
  }
}

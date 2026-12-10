/**
 * 基于 OpenAPI 自动生成契约（generated.ts）的编译期强类型 HTTP 客户端（Phase C3-C）。
 * - 静态校验路径模板、HTTP 方法、路径参数、请求体与响应返回类型；
 * - 运行时完整复用 api.js 的 CSRF、身份防串号守卫、幂等键与超时取消机制。
 */
import type { ApiEndpoints } from './generated';
import { api, query } from '../services/api.js';

export type ApiPath = keyof ApiEndpoints;
export type HttpMethodFor<P extends ApiPath> = Extract<keyof ApiEndpoints[P], string>;

type EndpointSpec<P extends ApiPath, M extends HttpMethodFor<P>> = ApiEndpoints[P][M] extends {
  request: infer Req;
  response: infer Res;
}
  ? { request: Req; response: Res }
  : never;

export type ApiRequestOf<P extends ApiPath, M extends HttpMethodFor<P>> = EndpointSpec<
  P,
  M
>['request'];
export type ApiResponseOf<P extends ApiPath, M extends HttpMethodFor<P>> = EndpointSpec<
  P,
  M
>['response'];

type ExtractPathParamNames<T extends string> = T extends `${string}{${infer Param}}${infer Rest}`
  ? Param | ExtractPathParamNames<Rest>
  : never;

export type PathParamsOf<P extends ApiPath> = [ExtractPathParamNames<P>] extends [never]
  ? Record<string, never>
  : Record<ExtractPathParamNames<P>, string>;

export type QueryParams = Record<string, string | number | boolean | null | undefined>;

export interface TypedRequestOptions<P extends ApiPath, M extends HttpMethodFor<P>> {
  params?: PathParamsOf<P>;
  query?: QueryParams;
  body?: ApiRequestOf<P, M>;
  idempotent?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
  skipUnauthorized?: boolean;
}

const API_PREFIX = '/api/v1';

/** 将 OpenAPI 路径模板解析为相对 /api/v1 的已编码请求路径。 */
export function resolveTypedApiPath<P extends ApiPath>(
  template: P,
  params?: Record<string, string>,
  queryParams?: QueryParams,
): string {
  const missing: string[] = [];
  const replaced = String(template).replace(/\{([^}]+)\}/g, (_match, key: string) => {
    const raw = params?.[key];
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      missing.push(key);
      return '';
    }
    return encodeURIComponent(String(raw));
  });
  if (missing.length > 0) {
    throw new Error(`缺少必填路径参数: ${missing.join(', ')}`);
  }
  const relative = replaced.startsWith(API_PREFIX) ? replaced.slice(API_PREFIX.length) : replaced;
  const qs = queryParams ? query(queryParams) : '';
  return `${relative}${qs}`;
}

export type TransportFn = (path: string, options?: Record<string, unknown>) => Promise<unknown>;

export function createTypedApiClient(transport: TransportFn = api as TransportFn) {
  async function request<P extends ApiPath, M extends HttpMethodFor<P>>(
    method: M,
    path: P,
    options?: TypedRequestOptions<P, M>,
  ): Promise<ApiResponseOf<P, M>> {
    const resolved = resolveTypedApiPath(
      path,
      options?.params as Record<string, string> | undefined,
      options?.query,
    );
    const callOptions: Record<string, unknown> = { method };
    if (options?.body !== undefined) callOptions.body = options.body;
    if (options?.idempotent !== undefined) callOptions.idempotent = options.idempotent;
    if (options?.signal !== undefined) callOptions.signal = options.signal;
    if (options?.timeoutMs !== undefined) callOptions.timeoutMs = options.timeoutMs;
    if (options?.skipUnauthorized !== undefined) {
      callOptions.skipUnauthorized = options.skipUnauthorized;
    }
    return (await transport(resolved, callOptions)) as ApiResponseOf<P, M>;
  }

  return {
    request,
    get<P extends { [K in ApiPath]: 'GET' extends HttpMethodFor<K> ? K : never }[ApiPath]>(
      path: P,
      options?: Omit<TypedRequestOptions<P, Extract<'GET', HttpMethodFor<P>>>, 'body'>,
    ) {
      return request('GET' as Extract<'GET', HttpMethodFor<P>>, path, options);
    },
    post<P extends { [K in ApiPath]: 'POST' extends HttpMethodFor<K> ? K : never }[ApiPath]>(
      path: P,
      options?: TypedRequestOptions<P, Extract<'POST', HttpMethodFor<P>>>,
    ) {
      return request('POST' as Extract<'POST', HttpMethodFor<P>>, path, options);
    },
    put<P extends { [K in ApiPath]: 'PUT' extends HttpMethodFor<K> ? K : never }[ApiPath]>(
      path: P,
      options?: TypedRequestOptions<P, Extract<'PUT', HttpMethodFor<P>>>,
    ) {
      return request('PUT' as Extract<'PUT', HttpMethodFor<P>>, path, options);
    },
    patch<P extends { [K in ApiPath]: 'PATCH' extends HttpMethodFor<K> ? K : never }[ApiPath]>(
      path: P,
      options?: TypedRequestOptions<P, Extract<'PATCH', HttpMethodFor<P>>>,
    ) {
      return request('PATCH' as Extract<'PATCH', HttpMethodFor<P>>, path, options);
    },
    delete<P extends { [K in ApiPath]: 'DELETE' extends HttpMethodFor<K> ? K : never }[ApiPath]>(
      path: P,
      options?: TypedRequestOptions<P, Extract<'DELETE', HttpMethodFor<P>>>,
    ) {
      return request('DELETE' as Extract<'DELETE', HttpMethodFor<P>>, path, options);
    },
  };
}

export const typedApi = createTypedApiClient();

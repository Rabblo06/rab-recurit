import {
  isPrivateRedisHost,
  isQueueRedisSplit,
  QUEUE_CONNECTION_REDIS_OPTIONS,
  queueRedisUrl,
  queueRedisUrlOf,
  REQUEST_PATH_CACHE_REDIS_OPTIONS,
  redisUrlProductionProblem,
  SUBSCRIBER_REDIS_OVERRIDES,
} from './redis-connection-profiles';

/** Step 6: the Redis client profiles and URL rules shared by the API and the Worker. */
describe('redis-connection-profiles', () => {
  it('request-path profile fails fast: no offline queue, one retry, short timeouts, bounded backoff', () => {
    expect(REQUEST_PATH_CACHE_REDIS_OPTIONS).toMatchObject({ enableOfflineQueue: false, maxRetriesPerRequest: 1, connectTimeout: 500, commandTimeout: 150 });
    const retry = REQUEST_PATH_CACHE_REDIS_OPTIONS.retryStrategy!;
    expect(retry(1)).toBe(200);
    expect(retry(1_000)).toBe(2_000);
    expect(Object.isFrozen(REQUEST_PATH_CACHE_REDIS_OPTIONS)).toBe(true);
  });

  it('queue / subscriber profile waits: maxRetriesPerRequest null (BullMQ Workers), ready check, offline queue on', () => {
    expect(QUEUE_CONNECTION_REDIS_OPTIONS).toEqual({ maxRetriesPerRequest: null, enableReadyCheck: true, enableOfflineQueue: true });
    expect(SUBSCRIBER_REDIS_OVERRIDES).toMatchObject({ maxRetriesPerRequest: null, enableReadyCheck: true, enableOfflineQueue: true, commandTimeout: undefined });
    // A subscriber duplicated from a request-path client must not inherit its command timeout.
    expect({ ...REQUEST_PATH_CACHE_REDIS_OPTIONS, ...SUBSCRIBER_REDIS_OVERRIDES }.commandTimeout).toBeUndefined();
  });

  it('REDIS_QUEUE_URL is used for BullMQ when set (non-blank), REDIS_URL otherwise', () => {
    expect(queueRedisUrl({ REDIS_URL: 'redis://a:6379' })).toBe('redis://a:6379');
    expect(queueRedisUrl({ REDIS_URL: 'redis://a:6379', REDIS_QUEUE_URL: '   ' })).toBe('redis://a:6379');
    expect(queueRedisUrl({ REDIS_URL: 'redis://a:6379', REDIS_QUEUE_URL: ' redis://q:6379 ' })).toBe('redis://q:6379');
    expect(isQueueRedisSplit({ REDIS_URL: 'redis://a:6379' })).toBe(false);
    expect(isQueueRedisSplit({ REDIS_QUEUE_URL: 'redis://q:6379' })).toBe(true);
    const get = (values: Record<string, unknown>) => ({ get: (key: string) => values[key] });
    expect(queueRedisUrlOf(get({ REDIS_URL: 'redis://a:6379', REDIS_QUEUE_URL: 'redis://q:6379' }))).toBe('redis://q:6379');
    expect(queueRedisUrlOf(get({ REDIS_URL: 'redis://a:6379', REDIS_QUEUE_URL: 42 }))).toBe('redis://a:6379');
  });

  it.each([
    ['localhost', true],
    ['127.0.0.1', true],
    ['127.8.9.10', true],
    ['[::1]', true],
    ['10.0.0.1', true],
    ['172.16.0.1', true],
    ['172.31.255.254', true],
    ['192.168.0.1', true],
    ['rab-redis', true],
    ['redis', true],
    ['172.15.0.1', false],
    ['172.32.0.1', false],
    ['192.169.0.1', false],
    ['169.254.169.254', false],
    ['8.8.8.8', false],
    ['999.1.1.1', false],
    ['12345', false],
    ['rab-redis.internal', false],
    ['localhost.', false],
    ['redis.example.com', false],
    ['fd00::1', false],
    ['::ffff:10.0.0.1', false],
    ['-bad', false],
    // Security review L1: octal / hex forms getaddrinfo would read as public addresses.
    ['010.1.1.1', false],
    ['0127.0.0.1', false],
    ['0172.16.0.1', false],
    ['10.01.1.1', false],
    ['0x7f000001', false],
    ['0x08080808', false],
    ['0X0A000001', false],
    ['', false],
  ])('isPrivateRedisHost(%p) = %p', (host, expected) => {
    expect(isPrivateRedisHost(host)).toBe(expected);
  });

  it('production rule: unset is left to the "required" rule; the message never carries the URL', () => {
    expect(redisUrlProductionProblem('REDIS_QUEUE_URL', undefined)).toBeNull();
    expect(redisUrlProductionProblem('REDIS_QUEUE_URL', '  ')).toBeNull();
    const secret = ['pw', 'canary', '91'].join('-');
    const message = redisUrlProductionProblem('REDIS_URL', `redis://u:${secret}@redis.example.com:6379`)!;
    expect(message).toMatch(/^REDIS_URL /);
    expect(message).not.toContain(secret);
    expect(message).not.toContain('redis.example.com');
  });
});

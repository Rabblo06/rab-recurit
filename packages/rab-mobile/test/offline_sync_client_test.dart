import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'package:rab_staff/core/api/api_client.dart';
import 'package:rab_staff/core/offline_sync/offline_config.dart';
import 'package:rab_staff/core/offline_sync/offline_entry.dart';
import 'package:rab_staff/core/offline_sync/offline_queue_store.dart';
import 'package:rab_staff/core/offline_sync/offline_sync_client.dart';
import 'package:rab_staff/core/offline_sync/offline_sync_controller.dart';

import 'support/biometric_test_support.dart';
import 'support/offline_test_support.dart';

/// M4 offline queue, PR 3: the sync client against a MOCKED `POST /rest/v1/attendance/me/sync` (DESIGN §3.5, §7.2).
/// The real endpoint does not exist yet and offline mode is OFF everywhere (owner HARD RULE).
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Map<String, String> secure;
  late DateTime now;
  late FakeBootClock boot;

  setUp(() {
    secure = {
      'rab.accessToken': 'access-1',
      'rab.refreshToken': 'refresh-1',
      'rab.sessionUserId': 'user-a',
    };
    stubSecureStorageChannel(secure);
    now = DateTime.utc(2026, 11, 21, 10);
    boot = FakeBootClock(elapsedMs: 1100000 + 60000);
  });
  tearDown(clearSecureStorageChannel);

  /// Seeds [n] pending clock-ins for [userId] (clientSeq 1..n).
  Future<void> seed(int n, {String userId = 'user-a'}) async {
    final store = OfflineQueueStore();
    for (var i = 1; i <= n; i++) {
      await store.append(
        userId,
        samplePunch(key: keyFor(i), seq: i, shiftId: 'shift-$i'),
      );
    }
  }

  /// The mocked server. [handle] gets the decoded entries of each sync request.
  ({
    ApiClient api,
    List<List<Map<String, dynamic>>> batches,
    List<http.Request> requests,
  })
  server(
    Future<http.Response> Function(List<Map<String, dynamic>> entries, int call)
    handle,
  ) {
    final batches = <List<Map<String, dynamic>>>[];
    final requests = <http.Request>[];
    final api = ApiClient(
      httpClient: MockClient((request) async {
        if (!request.url.path.endsWith(OfflineSyncClient.path)) {
          return http.Response('not found', 404);
        }
        requests.add(request);
        final entries = ((jsonDecode(request.body) as Map)['entries'] as List)
            .cast<Map<String, dynamic>>();
        batches.add(entries);
        return handle(entries, batches.length);
      }),
    );
    return (api: api, batches: batches, requests: requests);
  }

  http.Response ok(List<Map<String, Object?>> results, {String? ticket}) =>
      http.Response(
        jsonEncode({
          'serverNow': '2026-11-21T10:00:00.000Z',
          'results': results,
          'offlineTicket': ?ticket,
        }),
        200,
      );

  Map<String, Object?> applied(Map<String, dynamic> e) => {
    'idempotencyKey': e['idempotencyKey'],
    'outcome': 'applied',
    'type': e['type'],
    'appliedAt': '2026-11-21T09:00:00.000Z',
    'timeTrust': 'anchored',
    'flags': <String>[],
  };

  /// A controller whose last `/me/active` read said offline is on ([serverOn]); that read starts a sync of whatever is
  /// waiting, which the test's own `syncNow()` joins (single flight).
  Future<OfflineSyncController> controller(
    ApiClient api, {
    String userId = 'user-a',
    bool serverOn = true,
  }) async {
    final c = OfflineSyncController(
      userId: userId,
      bootClock: boot,
      signer: FakeEntrySigner(),
      buildFlag: true,
      deviceNow: () => now,
      client: OfflineSyncClient(api),
    );
    await c.ready;
    if (serverOn) {
      await c.ingestActive({
        'offline': {'enabled': true},
      }, fetchDuration: Duration.zero);
    }
    return c;
  }

  test(
    'security review M-2 (kept on purpose): with the server switched off, saved punches are still sent; a refusal stays visible with its code',
    () async {
      await seed(2);
      final s = server(
        (entries, _) async => ok([
          for (final e in entries)
            {
              'idempotencyKey': e['idempotencyKey'],
              'outcome': 'rejected',
              'code': 'OFFLINE_NOT_ENABLED',
            },
        ]),
      );
      final c = await controller(s.api, serverOn: false);
      await c.ingestActive({
        'offline': {'enabled': false},
      }, fetchDuration: Duration.zero);
      await c.syncNow(userInitiated: true);
      expect(s.batches, hasLength(1));
      expect(c.entries, hasLength(2));
      expect(
        c.entries.every(
          (e) =>
              e.state == QueuedPunchState.rejected &&
              e.code == 'OFFLINE_NOT_ENABLED',
        ),
        isTrue,
      );
      expect(c.hasUnsent, isFalse, reason: 'never blocks an online punch');
      expect(c.needsAttention, isTrue, reason: 'shown until dismissed');
    },
  );

  test(
    'sends pending entries in clientSeq order, at most 25 per request, and deletes applied ones',
    () async {
      await seed(30);
      final s = server(
        (entries, _) async => ok([for (final e in entries) applied(e)]),
      );
      final c = await controller(s.api);
      var appliedCalls = 0;
      c.onApplied = () => appliedCalls++;
      await c.syncNow();
      expect(s.batches.map((b) => b.length), [OfflineLimits.maxBatch, 5]);
      final seqs = [
        for (final b in s.batches)
          for (final e in b) e['clientSeq'] as int,
      ];
      expect(seqs, List.generate(30, (i) => i + 1));
      for (final e in s.batches.expand((b) => b)) {
        expect(e.keys.toSet().intersection(kForbiddenEntryFields), isEmpty);
        expect(e['sig'], isNotNull);
      }
      expect(c.entries, isEmpty);
      expect(secure.containsKey(OfflineQueueStore.queueKey('user-a')), isFalse);
      expect(appliedCalls, 1);
    },
  );

  test(
    'partial success: applied / duplicate / replayed deleted; rejected kept with its code; unanswered stays pending',
    () async {
      await seed(5);
      final s = server(
        (entries, _) async => ok([
          applied(entries[0]),
          {
            'idempotencyKey': entries[1]['idempotencyKey'],
            'outcome': 'duplicate',
          },
          {
            'idempotencyKey': entries[2]['idempotencyKey'],
            'outcome': 'replayed',
          },
          {
            'idempotencyKey': entries[3]['idempotencyKey'],
            'outcome': 'rejected',
            'code': 'INVALID_QR',
            'reason': 'revoked',
          },
          // entries[4]: no result at all.
          {'idempotencyKey': 'not-in-this-batch', 'outcome': 'applied'},
        ]),
      );
      final c = await controller(s.api);
      await c.syncNow();
      expect(
        s.batches,
        hasLength(1),
        reason: 'an unanswered entry does not loop',
      );
      expect(
        c.nextAutomaticAttemptAt,
        now.add(const Duration(seconds: 1)),
        reason: 'security review L-2: a run left incomplete backs off',
      );
      expect(c.entries.map((e) => e.idempotencyKey), [keyFor(4), keyFor(5)]);
      final rejected = c.entries.first;
      expect(rejected.state, QueuedPunchState.rejected);
      expect(rejected.code, 'INVALID_QR');
      expect(rejected.qrReason, 'revoked');
      expect(c.entries.last.state, QueuedPunchState.pending);
      expect(c.hasUnsent, isTrue);
      expect(c.needsAttention, isTrue);
    },
  );

  test('a replay of a stored refusal is a refusal, not a deletion', () async {
    await seed(1);
    final s = server(
      (entries, _) async => ok([
        {
          'idempotencyKey': entries[0]['idempotencyKey'],
          'outcome': 'replayed',
          'code': 'REPORT_FINALISED',
        },
      ]),
    );
    final c = await controller(s.api);
    await c.syncNow();
    expect(c.entries.single.state, QueuedPunchState.rejected);
    expect(c.entries.single.code, 'REPORT_FINALISED');
  });

  test(
    'a 400 for the batch resends one at a time and parks only the offending entry',
    () async {
      await seed(3);
      final s = server((entries, _) async {
        if (entries.any((e) => e['idempotencyKey'] == keyFor(2))) {
          return http.Response(
            '{"message":["property x should not exist"]}',
            400,
          );
        }
        return ok([for (final e in entries) applied(e)]);
      });
      final c = await controller(s.api);
      await c.syncNow();
      expect(s.batches.map((b) => b.length), [3, 1, 1, 1]);
      expect(c.entries.single.idempotencyKey, keyFor(2));
      expect(c.entries.single.state, QueuedPunchState.parked);
      // A parked entry is never resent.
      await c.syncNow(userInitiated: true);
      expect(s.batches, hasLength(4));
    },
  );

  test('429 waits for Retry-After, even for "Send now"', () async {
    await seed(1);
    var limited = true;
    final s = server((entries, _) async {
      if (limited) {
        return http.Response(
          '"ThrottlerException"',
          429,
          headers: {'retry-after': '30'},
        );
      }
      return ok([for (final e in entries) applied(e)]);
    });
    final c = await controller(s.api);
    await c.syncNow();
    expect(c.retryAfterUntil, now.add(const Duration(seconds: 30)));
    limited = false;
    await c.syncNow(userInitiated: true);
    expect(s.batches, hasLength(1));
    now = now.add(const Duration(seconds: 31));
    await c.syncNow();
    expect(s.batches, hasLength(2));
    expect(c.entries, isEmpty);
  });

  test(
    '5xx / network failures back off exponentially (1 s, 2 s, ... capped at 5 min); "Send now" skips the backoff',
    () async {
      await seed(1);
      var mode = 'down';
      final s = server((entries, _) async {
        if (mode == 'down') {
          throw http.ClientException('Network is unreachable');
        }
        if (mode == '503') return http.Response('{"message":"x"}', 503);
        return ok([for (final e in entries) applied(e)]);
      });
      final c = await controller(s.api);
      await c.syncNow();
      expect(c.nextAutomaticAttemptAt, now.add(const Duration(seconds: 1)));
      await c.syncNow();
      expect(s.batches, hasLength(1), reason: 'automatic retry waits');
      now = now.add(const Duration(seconds: 1));
      mode = '503';
      await c.syncNow();
      expect(c.nextAutomaticAttemptAt, now.add(const Duration(seconds: 2)));
      for (var i = 0; i < 12; i++) {
        await c.syncNow(userInitiated: true);
      }
      expect(
        c.nextAutomaticAttemptAt,
        now.add(OfflineLimits.maxBackoff),
        reason: 'capped at 5 min',
      );
      expect(c.entries.single.isPending, isTrue, reason: 'nothing lost');
      mode = 'ok';
      await c.syncNow(userInitiated: true);
      expect(c.entries, isEmpty);
      expect(
        c.nextAutomaticAttemptAt,
        isNull,
        reason: 'success resets the backoff',
      );
    },
  );

  // H240 (owner H245, option a): a 503's Retry-After is a floor on the 5xx backoff, capped at the same 5 min, and "Send
  // now" still skips it. An untrusted clock-in is applied at sync arrival (D4), so the wait never exceeds today's cap.
  // serverOn: false, so no /me/active read starts a sync of its own: every request below is one the test sends (the
  // queue is still sent, owner rule M-2).
  test(
    'H240: a 503 with Retry-After waits at least that long (the 5xx backoff, not the 429 wait); "Send now" skips it',
    () async {
      await seed(1);
      var mode = '503';
      final s = server((entries, _) async {
        if (mode == '503') {
          return http.Response(
            '{"message":"x"}',
            503,
            headers: {'retry-after': '30'},
          );
        }
        return ok([for (final e in entries) applied(e)]);
      });
      final c = await controller(s.api, serverOn: false);
      await c.syncNow();
      expect(s.batches, hasLength(1));
      expect(c.nextAutomaticAttemptAt, now.add(const Duration(seconds: 30)));
      expect(c.retryAfterUntil, isNull, reason: 'never the 429 wait');
      now = now.add(const Duration(seconds: 29));
      await c.syncNow();
      expect(s.batches, hasLength(1), reason: 'automatic retry waits');
      expect(c.entries.single.isPending, isTrue, reason: 'nothing lost');
      mode = 'ok';
      await c.syncNow(userInitiated: true);
      expect(s.batches, hasLength(2), reason: '"Send now" skips the floor');
      expect(c.entries, isEmpty);
      expect(c.nextAutomaticAttemptAt, isNull);
    },
  );

  test(
    'H240: a 503 Retry-After is capped at the 5xx cap (5 min), never the 15 min 429 cap',
    () async {
      await seed(1);
      final s = server(
        (entries, _) async => http.Response(
          '{"message":"x"}',
          503,
          headers: {'retry-after': '86400'},
        ),
      );
      final c = await controller(s.api, serverOn: false);
      await c.syncNow();
      expect(c.nextAutomaticAttemptAt, now.add(OfflineLimits.maxBackoff));
      expect(OfflineLimits.maxBackoff, const Duration(minutes: 5));
      expect(c.retryAfterUntil, isNull);
    },
  );

  test(
    'H240: a shorter 503 Retry-After keeps the exponential step; a Retry-After on any other 5xx is not a floor',
    () async {
      await seed(1);
      var status = 503;
      var retryAfter = '1';
      final s = server(
        (entries, _) async => http.Response(
          '{"message":"x"}',
          status,
          headers: {'retry-after': retryAfter},
        ),
      );
      final c = await controller(s.api, serverOn: false);
      await c.syncNow(userInitiated: true);
      await c.syncNow(userInitiated: true);
      await c.syncNow(userInitiated: true);
      expect(s.batches, hasLength(3));
      expect(
        c.nextAutomaticAttemptAt,
        now.add(const Duration(seconds: 4)),
        reason: 'third failure: the 4 s step beats a 1 s Retry-After',
      );
      status = 500;
      retryAfter = '120';
      await c.syncNow(userInitiated: true);
      expect(s.batches, hasLength(4));
      expect(
        c.nextAutomaticAttemptAt,
        now.add(const Duration(seconds: 8)),
        reason: 'a 500 keeps the plain backoff',
      );
    },
  );

  test(
    'H240: the controller itself uses Retry-After only on a 503 (a client that hands it over on a 500 gets no floor)',
    () async {
      await seed(1);
      final client = _StubSyncClient(
        ApiException(500, 'x', retryAfter: const Duration(seconds: 120)),
      );
      final c = OfflineSyncController(
        userId: 'user-a',
        bootClock: boot,
        signer: FakeEntrySigner(),
        buildFlag: true,
        deviceNow: () => now,
        client: client,
      );
      await c.ready;
      await c.syncNow();
      expect(client.calls, 1);
      expect(
        c.nextAutomaticAttemptAt,
        now.add(const Duration(seconds: 1)),
        reason: 'a 500 keeps the plain 1 s first step',
      );
      client.error = ApiException(
        503,
        'x',
        retryAfter: const Duration(seconds: 120),
      );
      await c.syncNow(userInitiated: true);
      expect(client.calls, 2);
      expect(
        c.nextAutomaticAttemptAt,
        now.add(const Duration(seconds: 120)),
        reason: 'the same value on a 503 is the floor',
      );
      expect(c.retryAfterUntil, isNull);
    },
  );

  test('a malformed 200 body deletes nothing', () async {
    await seed(2);
    final s = server((entries, _) async => http.Response('{"ok":true}', 200));
    final c = await controller(s.api);
    await c.syncNow();
    expect(c.entries, hasLength(2));
    expect(c.entries.every((e) => e.isPending), isTrue);
    expect(c.nextAutomaticAttemptAt, isNotNull);
  });

  test(
    '401: the shared client refreshes the token once and the batch is retried',
    () async {
      await seed(1);
      var calls = 0;
      final api = ApiClient(
        httpClient: MockClient((request) async {
          if (request.url.path.endsWith('/auth/refresh')) {
            return http.Response(
              jsonEncode({
                'accessToken': 'access-2',
                'refreshToken': 'refresh-2',
              }),
              200,
            );
          }
          calls++;
          if (request.headers['Authorization'] != 'Bearer access-2') {
            return http.Response('{"message":"Unauthorized"}', 401);
          }
          final entries = ((jsonDecode(request.body) as Map)['entries'] as List)
              .cast<Map<String, dynamic>>();
          return ok([for (final e in entries) applied(e)]);
        }),
      );
      final c = await controller(api);
      await c.syncNow();
      expect(calls, 2);
      expect(c.entries, isEmpty);
    },
  );

  test('401 with a dead session: stops and keeps every entry', () async {
    await seed(1);
    final api = ApiClient(
      httpClient: MockClient((request) async {
        if (request.url.path.endsWith('/auth/refresh')) {
          return http.Response('{"message":"Unauthorized"}', 401);
        }
        return http.Response('{"message":"Unauthorized"}', 401);
      }),
    );
    final c = await controller(api);
    await c.syncNow();
    expect(c.entries.single.isPending, isTrue);
  });

  test(
    'a fresh ticket in the response is stored with the boot reading at receipt',
    () async {
      await seed(1);
      final s = server(
        (entries, _) async =>
            ok([for (final e in entries) applied(e)], ticket: 'fresh-ticket'),
      );
      final c = await controller(s.api);
      await c.ingestActive({
        'offline': {'enabled': true},
        'offlineTicket': 'old-ticket',
      }, fetchDuration: Duration.zero);
      await c.syncNow(userInitiated: true);
      final stored = jsonDecode(secure[OfflineQueueStore.ticketKey('user-a')]!);
      expect(stored['token'], 'fresh-ticket');
      expect(stored['ticketBootMs'], boot.elapsedMs);
    },
  );

  test('entries older than 72 h are never sent', () async {
    await seed(1);
    boot.advance(OfflineLimits.maxSyncDelay + const Duration(hours: 1));
    final s = server((entries, _) async => ok([]));
    final c = await controller(s.api);
    await c.syncNow(userInitiated: true);
    expect(s.batches, isEmpty);
    expect(c.entries.single.state, QueuedPunchState.tooOld);
  });

  test('a time clamped to the schedule is explained once (D3)', () async {
    await seed(1);
    final s = server(
      (entries, _) async => ok([
        {
          ...applied(entries[0]),
          'flags': ['clamped_to_schedule'],
        },
      ]),
    );
    final c = await controller(s.api);
    await c.syncNow();
    expect(c.notices.single, contains('your shift start'));
    expect(c.hasSomethingToShow, isTrue);
    c.dismissNotice(c.notices.single);
    expect(c.hasSomethingToShow, isFalse);
  });

  test('another user\'s queue on the same phone is never sent', () async {
    await seed(3, userId: 'user-a');
    final s = server(
      (entries, _) async => ok([for (final e in entries) applied(e)]),
    );
    final b = await controller(s.api, userId: 'user-b');
    await b.syncNow(userInitiated: true);
    expect(s.batches, isEmpty);
    expect((await OfflineQueueStore().load('user-a')).entries, hasLength(3));
  });

  test('single-flight: concurrent syncs share one request', () async {
    await seed(2);
    final s = server(
      (entries, _) async => ok([for (final e in entries) applied(e)]),
    );
    final c = await controller(s.api);
    await Future.wait([
      c.syncNow(),
      c.syncNow(),
      c.syncNow(userInitiated: true),
    ]);
    expect(s.batches, hasLength(1));
  });

  test(
    'a successful /me/active read triggers a sync of what is waiting',
    () async {
      await seed(1);
      final s = server(
        (entries, _) async => ok([for (final e in entries) applied(e)]),
      );
      final c = await controller(s.api);
      await c.ingestActive({
        'offline': {'enabled': true},
        'offlineTicket': 't',
      }, fetchDuration: Duration.zero);
      await c.syncNow(); // joins the run ingestActive started
      expect(s.batches, hasLength(1));
      expect(c.entries, isEmpty);
    },
  );

  test(
    'response parsing: unknown outcomes and malformed items are ignored, a bad code is not trusted',
    () {
      final r = SyncBatchResponse.parse({
        'results': [
          {'idempotencyKey': 'a', 'outcome': 'teleported'},
          'garbage',
          {'idempotencyKey': 'b', 'outcome': 'rejected', 'code': 'drop table;'},
        ],
      });
      expect(r.results, hasLength(2));
      expect(r.results.first.acknowledged, isFalse);
      expect(r.results.first.rejected, isFalse);
      expect(r.results.last.rejected, isTrue);
      expect(r.results.last.code, 'UNKNOWN');
      expect(() => SyncBatchResponse.parse([]), throwsFormatException);
    },
  );

  test(
    'security review L5: the run stops at the first unanswered entry; nothing after it overtakes it',
    () async {
      await seed(30);
      final s = server(
        (entries, _) async => ok([
          for (final e in entries)
            if (e['clientSeq'] != 3) applied(e),
        ]),
      );
      final c = await controller(s.api);
      await c.syncNow();
      expect(s.batches, hasLength(1), reason: 'entries 26-30 were not sent');
      expect(c.entries.first.idempotencyKey, keyFor(3));
      expect(c.entries.first.isPending, isTrue);
      expect(c.entries.map((e) => e.entry.clientSeq), [3, 26, 27, 28, 29, 30]);
    },
  );

  test(
    'security review L5: a 400 bisect stops at the first entry left unanswered',
    () async {
      await seed(3);
      final s = server((entries, _) async {
        if (entries.length > 1) return http.Response('{"message":"bad"}', 400);
        if (entries.single['clientSeq'] == 1) return ok([]);
        return ok([for (final e in entries) applied(e)]);
      });
      final c = await controller(s.api);
      await c.syncNow();
      expect(s.batches.map((b) => b.length), [3, 1]);
      expect(c.pendingCount, 3);
    },
  );

  test(
    'security review L6: never sends while the session belongs to another user (account-switch window)',
    () async {
      await seed(2);
      secure['rab.sessionUserId'] = 'user-z';
      final s = server(
        (entries, _) async => ok([for (final e in entries) applied(e)]),
      );
      final c = await controller(s.api);
      await c.syncNow(userInitiated: true);
      expect(s.batches, isEmpty);
      secure.remove('rab.sessionUserId');
      await c.syncNow(userInitiated: true);
      expect(s.batches, isEmpty, reason: 'no session user: fail closed');
      secure['rab.sessionUserId'] = 'user-a';
      await c.syncNow(userInitiated: true);
      expect(s.batches, hasLength(1));
    },
  );

  test(
    'security review L6: a build without the offline flag never sends, even leftovers',
    () async {
      await seed(2);
      final s = server(
        (entries, _) async => ok([for (final e in entries) applied(e)]),
      );
      final c = OfflineSyncController(
        userId: 'user-a',
        bootClock: boot,
        signer: FakeEntrySigner(),
        buildFlag: false,
        deviceNow: () => now,
        client: OfflineSyncClient(s.api),
      );
      await c.ready;
      await c.ingestActive({
        'offline': {'enabled': true},
      }, fetchDuration: Duration.zero);
      await c.syncNow(userInitiated: true);
      expect(s.batches, isEmpty);
      expect(
        c.hasUnsent,
        isTrue,
        reason: 'still visible; the logout guard offers discard',
      );
    },
  );

  test('security review L6: Retry-After is capped at 15 min', () async {
    await seed(1);
    final s = server(
      (entries, _) async =>
          http.Response('"slow down"', 429, headers: {'retry-after': '86400'}),
    );
    final c = await controller(s.api);
    await c.syncNow();
    expect(c.retryAfterUntil, now.add(OfflineLimits.maxRetryAfter));
  });

  // Owner rule M-2 (2026-12-12): after offline is switched off, a saved punch may still be sent only if it was captured
  // while offline was ON, only within 72 h of capture, and only through every normal check and manager review. The
  // server enforces all three on POST /attendance/me/sync; these tests pin what the phone does about each.
  group('owner rule M-2: sync after offline is switched off', () {
    test(
      'a punch pressed while offline was off is never saved, so it can never be sent',
      () async {
        final s = server(
          (entries, _) async => ok([for (final e in entries) applied(e)]),
        );
        final c = await controller(s.api, serverOn: false);
        await c.ingestActive({
          'offline': {'enabled': false},
        }, fetchDuration: Duration.zero);
        final result = await c.capture(
          type: OfflinePunchType.clockIn,
          shiftId: 'shift-1',
          idempotencyKey: c.newIdempotencyKey(),
          qrToken: 'qr-text',
        );
        expect(result.outcome, OfflineCaptureOutcome.notEnabled);
        await c.syncNow(userInitiated: true);
        expect(c.entries, isEmpty);
        expect(s.batches, isEmpty);
      },
    );

    test(
      'after the switch goes off, only the punch saved while it was on is sent; a new press is refused',
      () async {
        await seed(
          1,
        ); // saved while offline was on (it carries the ticket the server issued then)
        final s = server(
          (entries, _) async => ok([for (final e in entries) applied(e)]),
        );
        final c = await controller(s.api, serverOn: false);
        await c.ingestActive({
          'offline': {'enabled': false},
        }, fetchDuration: Duration.zero);
        final later = await c.capture(
          type: OfflinePunchType.clockIn,
          shiftId: 'shift-9',
          idempotencyKey: c.newIdempotencyKey(),
          qrToken: 'qr-text',
        );
        expect(later.outcome, OfflineCaptureOutcome.notEnabled);
        await c.syncNow(userInitiated: true);
        final sent = [
          for (final b in s.batches)
            for (final e in b) e['idempotencyKey'],
        ];
        expect(sent, [keyFor(1)]);
        expect(s.batches.expand((b) => b).single['ticket'], 'ticket-jws');
        expect(c.entries, isEmpty);
      },
    );

    test(
      'after the switch goes off, a punch older than 72 h is still never sent',
      () async {
        await seed(1);
        boot.advance(OfflineLimits.maxSyncDelay + const Duration(minutes: 1));
        final s = server(
          (entries, _) async => ok([for (final e in entries) applied(e)]),
        );
        final c = await controller(s.api, serverOn: false);
        await c.ingestActive({
          'offline': {'enabled': false},
        }, fetchDuration: Duration.zero);
        await c.syncNow(userInitiated: true);
        expect(s.batches, isEmpty);
        expect(c.entries.single.state, QueuedPunchState.tooOld);
      },
    );

    test(
      'a sent punch carries the same evidence as a live one and only counts once the server applies it',
      () async {
        await seed(1);
        var applies = 0;
        final s = server((entries, _) async => ok([]));
        final c = await controller(s.api, serverOn: false);
        c.onApplied = () => applies++;
        await c.ingestActive({
          'offline': {'enabled': false},
        }, fetchDuration: Duration.zero);
        await c.syncNow(userInitiated: true);
        final sent = s.batches.expand((b) => b).first;
        expect(sent['qrToken'], 'qr-text');
        expect(sent['shiftId'], 'shift-1');
        expect(sent['sig'], isNotNull);
        // No answer for it: it stays waiting, nothing is treated as recorded, and the attendance is not re-read.
        expect(c.entries.single.state, QueuedPunchState.pending);
        expect(applies, 0);
      },
    );
  });
}

/// A sync client that never reaches HTTP: every batch fails with [error], so the controller's own status check is
/// what the test pins (the real [ApiClient] only hands over `Retry-After` on a 429 or a 503).
class _StubSyncClient implements OfflineSyncClient {
  _StubSyncClient(this.error);
  ApiException error;
  int calls = 0;

  @override
  Future<String?> sessionUserId() async => 'user-a';

  @override
  Future<SyncBatchResponse> postBatch(List<OfflineEntry> entries) async {
    calls++;
    throw error;
  }
}

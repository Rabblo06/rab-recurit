import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'package:rab_staff/core/api/api_client.dart';
import 'package:rab_staff/features/venue_manager/venue_manager_provider.dart';

import 'support/biometric_test_support.dart';

/// Owner decision 60: `GET /offers` counts the exact total on page 1 only.
/// Pages 2+ answer `total: null`, and every page says `hasMore`. The Venue
/// Manager provider reads every page of that list, so it must follow
/// `hasMore` and never cast a null `total` (that used to crash the refresh).
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Map<String, String> secureStore;
  setUp(() {
    secureStore = {};
    stubSecureStorageChannel(secureStore);
  });
  tearDown(clearSecureStorageChannel);

  Map<String, dynamic> offer(int i) => {
    'id': 'offer-$i',
    'status': 'pending',
    'sentAt': '2026-11-20T09:00:00.000Z',
    'expiresAt': '2026-11-21T09:00:00.000Z',
    'respondedAt': null,
    'declineReason': null,
    'staffAcceptedAt': null,
    'managerConfirmedAt': null,
    'managerRejectedAt': null,
    'rejectionReason': null,
    'estimatedPayPence': 6000,
    'shiftId': 'shift-1',
    'startsAt': '2026-11-22T18:00:00.000Z',
    'endsAt': '2026-11-22T23:00:00.000Z',
    'venueName': 'Riverside Hotel',
    'roleName': 'Bartender',
    'staffProfileId': 'staff-$i',
    'staffName': 'Staff $i',
    'payRatePence': 1200,
  };

  /// The server's offers contract after decision 60, over [count] offers.
  Map<String, dynamic> offersPage(int count, int page, int limit) {
    final start = (page - 1) * limit;
    final end = (start + limit).clamp(0, count);
    return {
      'data': [for (var i = start; i < end; i++) offer(i)],
      'total': page == 1 ? count : null,
      'hasMore': end < count,
    };
  }

  group('isLastListPage', () {
    test('hasMore decides when present, whatever total says', () {
      expect(isLastListPage({'total': null, 'hasMore': true}, 100), isFalse);
      expect(isLastListPage({'total': null, 'hasMore': false}, 107), isTrue);
      expect(isLastListPage({'total': 5, 'hasMore': false}, 1), isTrue);
      expect(isLastListPage({'total': 1, 'hasMore': true}, 1), isFalse);
    });

    test('a route without hasMore still ends at total', () {
      expect(isLastListPage({'total': 3}, 2), isFalse);
      expect(isLastListPage({'total': 3}, 3), isTrue);
    });

    test('a page with neither hasMore nor total is refused, not guessed', () {
      expect(() => isLastListPage({'total': null}, 1), throwsStateError);
      expect(() => isLastListPage(<String, dynamic>{}, 1), throwsStateError);
    });
  });

  test(
    'all() reads every offers page by hasMore when pages 2+ have a null total',
    () async {
      final queries = <Map<String, String>>[];
      final api = ApiClient(
        httpClient: MockClient((request) async {
          queries.add(request.url.queryParameters);
          final page = int.parse(request.url.queryParameters['page']!);
          final limit = int.parse(request.url.queryParameters['limit']!);
          return http.Response(jsonEncode(offersPage(257, page, limit)), 200);
        }),
      );
      final provider = VenueManagerProvider(api, 'user-1');
      addTearDown(provider.dispose);

      final rows = await provider.all('/offers');

      expect(rows, hasLength(257));
      expect(rows.map((r) => r['id']).toSet(), hasLength(257));
      expect(queries.map((q) => q['page']), ['1', '2', '3']);
      expect(queries.every((q) => q['limit'] == '100'), isTrue);
    },
  );

  test(
    'all() fails on an empty page while hasMore is true, never a short list',
    () async {
      final api = ApiClient(
        httpClient: MockClient((request) async {
          final page = request.url.queryParameters['page'];
          final body = page == '1'
              ? {
                  'data': [for (var i = 0; i < 100; i++) offer(i)],
                  'total': 150,
                  'hasMore': true,
                }
              : {'data': <dynamic>[], 'total': null, 'hasMore': true};
          return http.Response(jsonEncode(body), 200);
        }),
      );
      final provider = VenueManagerProvider(api, 'user-1');
      addTearDown(provider.dispose);

      await expectLater(provider.all('/offers'), throwsStateError);
    },
  );

  test(
    'a full refresh loads a multi-page offers list with a null total on page 2',
    () async {
      final offerPages = <String>[];
      final api = ApiClient(
        httpClient: MockClient((request) async {
          final path = request.url.path;
          final q = request.url.queryParameters;
          Object body;
          if (path.endsWith('/auth/capabilities')) {
            body = {'schedule.view': true, 'venue.view': true};
          } else if (path.endsWith('/offers')) {
            offerPages.add(q['page']!);
            body = offersPage(
              150,
              int.parse(q['page']!),
              int.parse(q['limit']!),
            );
          } else if (path.endsWith('/shifts/sent')) {
            body = {'data': <dynamic>[], 'total': 0, 'counts': <String, int>{}};
          } else if (path.endsWith('/shifts') ||
              path.endsWith('/venues') ||
              path.endsWith('/job-roles')) {
            body = {'data': <dynamic>[], 'total': 0};
          } else {
            return http.Response('not found', 404);
          }
          return http.Response(jsonEncode(body), 200);
        }),
      );
      final provider = VenueManagerProvider(api, 'user-1');
      addTearDown(provider.dispose);

      await provider.refresh();

      expect(provider.error, isNull);
      expect(offerPages, ['1', '2']);
      expect(provider.offers, hasLength(150));
      expect(provider.offers.last.id, 'offer-149');
    },
  );
}

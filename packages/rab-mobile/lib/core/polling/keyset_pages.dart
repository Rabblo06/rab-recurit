import '../api/api_client.dart';

/// Reads every page of a keyset-paged list (API contract §3: `?limit=&cursor=` → `{data, nextCursor}`), first page
/// without a cursor, until `nextCursor` is null. Nothing is truncated: the walk only ends at the server's own end.
///
/// Rollout (a server without keyset paging yet): a 400 on the first page (unknown parameter) or a bare-array answer
/// that may have been cut at [limit] falls back to ONE legacy call of [path] with no parameters, which keeps that
/// server's original default. A bare array shorter than [limit] is already complete.
Future<List<Map<String, dynamic>>> fetchAllKeysetPages(
  ApiClient api,
  String path, {
  required int limit,
  String? query,
  bool background = false,
  int maxPages = 100,
}) async {
  Future<List<Map<String, dynamic>>> legacy() async =>
      ((await api.get(path, background: background)) as List)
          .cast<Map<String, dynamic>>();

  final rows = <Map<String, dynamic>>[];
  final seen = <String>{};
  String? cursor;
  for (var page = 0; page < maxPages; page++) {
    final params = [
      ?query,
      'limit=$limit',
      if (cursor != null) 'cursor=${Uri.encodeQueryComponent(cursor)}',
    ].join('&');
    final Object? response;
    try {
      response = await api.get('$path?$params', background: background);
    } on ApiException catch (e) {
      if (page == 0 && e.statusCode == 400) return legacy();
      rethrow;
    }
    if (response is List) {
      if (page == 0) {
        return response.length < limit
            ? response.cast<Map<String, dynamic>>()
            : legacy();
      }
      throw StateError('The list changed while loading. Please refresh.');
    }
    final map = response as Map;
    rows.addAll((map['data'] as List).cast<Map<String, dynamic>>());
    final next = map['nextCursor'];
    if (next is! String || next.isEmpty) return rows;
    if (!seen.add(next)) {
      throw StateError('The list repeated a page. Please refresh.');
    }
    cursor = next;
  }
  throw StateError('The list is too long to load at once. Please refresh.');
}

/// Reads only the FIRST page of a keyset-paged list (owner M5: an automatic refresh merges the newest rows into what
/// is already loaded instead of walking every page). [complete] is true when that page is the whole list
/// (`nextCursor` null), so the caller can replace instead of merge.
///
/// A server without keyset paging answers as in [fetchAllKeysetPages]: a 400, or a bare array that may have been cut
/// at [limit], falls back to ONE legacy call, which is complete.
Future<({List<Map<String, dynamic>> rows, bool complete})> fetchFirstKeysetPage(
  ApiClient api,
  String path, {
  required int limit,
  bool background = false,
}) async {
  Future<({List<Map<String, dynamic>> rows, bool complete})> legacy() async => (
    rows: ((await api.get(path, background: background)) as List)
        .cast<Map<String, dynamic>>(),
    complete: true,
  );

  final Object? response;
  try {
    response = await api.get('$path?limit=$limit', background: background);
  } on ApiException catch (e) {
    if (e.statusCode == 400) return legacy();
    rethrow;
  }
  if (response is List) {
    return response.length < limit
        ? (rows: response.cast<Map<String, dynamic>>(), complete: true)
        : legacy();
  }
  final map = response as Map;
  final next = map['nextCursor'];
  return (
    rows: (map['data'] as List).cast<Map<String, dynamic>>(),
    complete: next is! String || next.isEmpty,
  );
}

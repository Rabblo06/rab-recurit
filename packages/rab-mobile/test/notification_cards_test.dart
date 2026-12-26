import 'dart:async';
import 'package:rab_staff/core/widgets/crew_spinner.dart';
import 'support/biometric_test_support.dart';
import 'dart:convert';
import 'dart:io';
import 'dart:ui' as ui;
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:provider/provider.dart';
import 'package:rab_staff/core/api/api_client.dart';
import 'package:rab_staff/core/theme/tokens.dart';
import 'package:rab_staff/features/notifications/notifications_provider.dart';
import 'package:rab_staff/features/notifications/notifications_screen.dart';

void main() {
  setUp(() => stubSecureStorageChannel({}));
  tearDown(clearSecureStorageChannel);
  setUpAll(() async {
    final fonts =
        '${File(Platform.resolvedExecutable).parent.parent.parent.path}/material_fonts';
    for (final e in {
      'Roboto': 'roboto-regular.ttf',
      'MaterialIcons': 'materialicons-regular.otf',
    }.entries) {
      await (FontLoader(e.key)..addFont(
            File('$fonts/${e.value}').readAsBytes().then(ByteData.sublistView),
          ))
          .load();
    }
  });
  testWidgets('first load shows a loading indicator, then the list', (
    t,
  ) async {
    final gate = Completer<void>();
    final provider = NotificationsProvider(
      ApiClient(
        httpClient: MockClient((r) async {
          if (r.url.path.endsWith('/unread-count')) {
            return http.Response('{"count":0}', 200);
          }
          if (r.url.path.endsWith('/notifications')) {
            await gate.future;
            return http.Response('[]', 200);
          }
          return http.Response('{}', 200);
        }),
      ),
    );
    await t.pumpWidget(
      ChangeNotifierProvider.value(
        value: provider,
        child: MaterialApp(
          theme: buildLightTheme(),
          home: const NotificationsScreen(),
        ),
      ),
    );
    await t.pump();
    expect(find.byKey(const ValueKey('notifications-loading')), findsOneWidget);
    expect(find.text('No notifications yet.'), findsNothing);
    gate.complete();
    await t.pumpAndSettle();
    expect(find.byKey(const ValueKey('notifications-loading')), findsNothing);
    expect(find.text('No notifications yet.'), findsOneWidget);
    await t.pumpWidget(const SizedBox.shrink());
    provider.dispose();
  });

  for (final dark in [false, true]) {
    for (final scale in [1.0, 2.0]) {
      testWidgets('Notification reference cards dark=$dark scale=$scale', (
        t,
      ) async {
        t.view.physicalSize = const Size(360, 800);
        t.view.devicePixelRatio = 1;
        addTearDown(t.view.reset);
        var read = false;
        final refreshGate = Completer<void>();
        final calls = <String>[];
        final provider = NotificationsProvider(
          ApiClient(
            httpClient: MockClient((r) async {
              calls.add(r.url.path);
              if (r.url.path.endsWith('/read')) read = true;
              if (r.url.path.endsWith('/unread-count')) {
                return http.Response('{"count":1}', 200);
              }
              if (r.url.path.endsWith('/notifications')) {
                if (read) await refreshGate.future;
                return http.Response(
                  jsonEncode([
                    {
                      'id': 'one',
                      'type': 'offer',
                      'title': 'Shift confirmed',
                      'message':
                          'Your shift is confirmed. Check the venue details before you arrive.',
                      'createdAt': '2026-12-02T12:00:00Z',
                      'readAt': read ? '2026-12-02T13:00:00Z' : null,
                    },
                    {
                      'id': 'two',
                      'type': 'update',
                      'title': 'Schedule updated',
                      'message': 'Your latest schedule is ready.',
                      'createdAt': '2026-12-02T11:00:00Z',
                      'readAt': '2026-12-02T12:00:00Z',
                    },
                  ]),
                  200,
                );
              }
              return http.Response('{}', 200);
            }),
          ),
        );
        final key = GlobalKey();
        await t.pumpWidget(
          ChangeNotifierProvider.value(
            value: provider,
            child: MaterialApp(
              debugShowCheckedModeBanner: false,
              theme: dark ? buildDarkTheme() : buildLightTheme(),
              builder: (context, child) => MediaQuery(
                data: MediaQuery.of(
                  context,
                ).copyWith(textScaler: TextScaler.linear(scale)),
                child: child!,
              ),
              home: RepaintBoundary(
                key: key,
                child: const NotificationsScreen(),
              ),
            ),
          ),
        );
        await t.pumpAndSettle();
        expect(find.text('1'), findsOneWidget);
        expect(find.text('SC'), findsOneWidget);
        expect(t.takeException(), isNull);
        if (scale == 1) {
          await t.runAsync(() async {
            final image =
                await (key.currentContext!.findRenderObject()
                        as RenderRepaintBoundary)
                    .toImage();
            final bytes = await image.toByteData(
              format: ui.ImageByteFormat.png,
            );
            await Directory(
              'build/notification-review',
            ).create(recursive: true);
            await File(
              'build/notification-review/cards-$dark.png',
            ).writeAsBytes(bytes!.buffer.asUint8List());
            image.dispose();
          });
        }
        await t.tap(find.text('Shift confirmed'));
        await t.pump();
        await t.pump(const Duration(milliseconds: 100));
        expect(find.text('Shift confirmed'), findsOneWidget);
        expect(find.text('Schedule updated'), findsOneWidget);
        expect(find.byType(CrewSpinner), findsNothing);
        refreshGate.complete();
        await t.pumpAndSettle();
        expect(
          calls.any((path) => path.endsWith('/notifications/one/read')),
          isTrue,
        );
        expect(find.text('1'), findsNothing);
        expect(t.takeException(), isNull);
        await t.pumpWidget(const SizedBox.shrink());
        provider.dispose();
      });
    }
  }
}

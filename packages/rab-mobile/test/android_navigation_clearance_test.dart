import 'dart:io';
import 'dart:ui' as ui;
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rab_staff/navigation/moving_tab_bar.dart';
import 'package:rab_staff/core/widgets/schedule_calendar.dart';
import 'package:rab_staff/features/calendar/calendar_view.dart';
import 'calendar_ui_test.dart' as fixture;

void main() {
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
  for (final size in [const Size(320, 740), const Size(430, 932)]) {
    for (final inset in [24.0, 48.0]) {
      for (final dark in [false, true]) {
        testWidgets('Android clearance $size inset=$inset dark=$dark', (
          t,
        ) async {
          t.view.physicalSize = size;
          t.view.devicePixelRatio = 1;
          addTearDown(t.view.reset);
          final capture = GlobalKey();
          var keyboard = 0.0;
          late StateSetter update;
          var opened = false;
          await t.pumpWidget(
            MaterialApp(
              debugShowCheckedModeBanner: false,
              theme: ThemeData(
                platform: TargetPlatform.android,
                brightness: dark ? Brightness.dark : Brightness.light,
                fontFamily: 'Roboto',
              ),
              home: StatefulBuilder(
                builder: (context, setState) {
                  update = setState;
                  return MediaQuery(
                    data: MediaQueryData(
                      size: size,
                      padding: EdgeInsets.only(
                        top: 24,
                        bottom: keyboard > 0 ? 0 : inset,
                      ),
                      viewPadding: EdgeInsets.only(top: 24, bottom: inset),
                      viewInsets: EdgeInsets.only(bottom: keyboard),
                      textScaler: const TextScaler.linear(1.5),
                    ),
                    child: RepaintBoundary(
                      key: capture,
                      child: Scaffold(
                        backgroundColor: dark
                            ? const Color(0xFF202023)
                            : CalendarTokens.background,
                        body: ScheduleCalendar(
                          now: DateTime(2026, 9, 30),
                          emptyTitle: 'No shifts',
                          entries: [
                            for (var i = 0; i < 4; i++)
                              ScheduleCalendarEntry(
                                id: '$i',
                                start: DateTime(2026, 9, 30, 12),
                                end: DateTime(2026, 9, 30, 18),
                                builder: (_) => CalendarShiftCard(
                                  key: ValueKey('card-$i'),
                                  item: fixture.item('$i'),
                                  onOpen: () => opened = true,
                                ),
                              ),
                          ],
                        ),
                        bottomNavigationBar: MovingTabBar(
                          index: 1,
                          onSelected: (_) {},
                        ),
                      ),
                    ),
                  );
                },
              ),
            ),
          );
          await t.pumpAndSettle();
          final scroll = find.byKey(const ValueKey('calendar-agenda-scroll'));
          final controller = t
              .widget<SingleChildScrollView>(scroll)
              .controller!;
          controller.jumpTo(controller.position.maxScrollExtent);
          await t.pumpAndSettle();
          final nav = find.byKey(const ValueKey('navigation-shell'));
          final before = t.getRect(nav);
          final card = find.byKey(const ValueKey('card-3'));
          expect(t.getRect(card).bottom, lessThan(before.top));
          final arrow = find.descendant(
            of: card,
            matching: find.byIcon(Icons.north_east),
          );
          expect(t.getRect(arrow).bottom, lessThan(before.top));
          await t.tap(arrow);
          await t.pumpAndSettle();
          expect(opened, isTrue);
          if (const bool.fromEnvironment('NAV_CAPTURE')) {
            await t.runAsync(() async {
              final image =
                  await (capture.currentContext!.findRenderObject()
                          as RenderRepaintBoundary)
                      .toImage();
              final bytes = await image.toByteData(
                format: ui.ImageByteFormat.png,
              );
              await Directory(
                'build/navigation-review',
              ).create(recursive: true);
              await File(
                'build/navigation-review/${const String.fromEnvironment('NAV_STAGE', defaultValue: 'after')}-${size.width.toInt()}-${inset.toInt()}-$dark.png',
              ).writeAsBytes(bytes!.buffer.asUint8List());
              image.dispose();
            });
          }
          if (!const bool.fromEnvironment('NAV_BEFORE')) {
            expect(size.height - before.bottom, inset + 8);
          }
          update(() => keyboard = 280);
          await t.pumpAndSettle();
          if (!const bool.fromEnvironment('NAV_BEFORE')) {
            expect(t.getRect(nav), before);
          }
          update(() => keyboard = 0);
          await t.pumpAndSettle();
          expect(t.getRect(nav), before);
          for (var i = 0; i < 4; i++) {
            final hit = t.getSize(find.byKey(ValueKey('navigation-item-$i')));
            expect(hit.width, greaterThanOrEqualTo(48));
            expect(hit.height, 48);
          }
          expect(t.takeException(), isNull);
        });
      }
    }
  }
}

import 'dart:io';
import 'dart:ui' as ui;
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rab_staff/core/widgets/history_period.dart';

void main() {
  setUpAll(() async {
    final fonts =
        '${File(Platform.resolvedExecutable).parent.parent.parent.path}/material_fonts';
    for (final entry in {
      'Roboto': 'roboto-regular.ttf',
      'MaterialIcons': 'materialicons-regular.otf',
    }.entries) {
      await (FontLoader(entry.key)..addFont(
            File(
              '$fonts/${entry.value}',
            ).readAsBytes().then((b) => ByteData.sublistView(b)),
          ))
          .load();
    }
  });
  final boundary = GlobalKey();
  HistoryPeriod? result;
  Future<void> mount(
    WidgetTester t, {
    Size size = const Size(390, 844),
    bool dark = false,
    bool reduced = false,
    double scale = 1,
    TargetPlatform platform = TargetPlatform.android,
  }) async {
    t.view.physicalSize = size;
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.resetPhysicalSize);
    addTearDown(t.view.resetDevicePixelRatio);
    result = null;
    await t.pumpWidget(
      RepaintBoundary(
        key: boundary,
        child: MaterialApp(
          debugShowCheckedModeBanner: false,
          theme: ThemeData(
            fontFamily: 'Roboto',
            brightness: dark ? Brightness.dark : Brightness.light,
            platform: platform,
          ),
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(context).copyWith(
              textScaler: TextScaler.linear(scale),
              disableAnimations: reduced,
              padding: const EdgeInsets.only(top: 24, bottom: 24),
            ),
            child: child!,
          ),
          home: Builder(
            builder: (context) => Scaffold(
              body: Center(
                child: TextButton(
                  onPressed: () async {
                    result = await pickHistoryPeriod(
                      context,
                      HistoryPeriod.month(DateTime(2026, 12)),
                      staff: true,
                    );
                  },
                  child: const Text('Open dates'),
                ),
              ),
            ),
          ),
        ),
      ),
    );
    await t.tap(find.text('Open dates'));
    await t.pumpAndSettle();
  }

  Future<void> capture(WidgetTester t, String name) async {
    if (!const bool.fromEnvironment('PICKER_CAPTURE')) return;
    debugDisableShadows = false;
    (boundary.currentContext!.findRenderObject() as RenderRepaintBoundary).markNeedsPaint();
    await t.pump();
    await t.runAsync(() async {
      final image =
          await (boundary.currentContext!.findRenderObject()
                  as RenderRepaintBoundary)
              .toImage();
      final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
      await Directory('build/history-review/picker').create(recursive: true);
      await File(
        'build/history-review/picker/$name.png',
      ).writeAsBytes(bytes!.buffer.asUint8List());
      image.dispose();
    });
    debugDisableShadows = true;
  }

  Future<void> tap(WidgetTester t, String label) async {
    await t.ensureVisible(find.text(label).last);
    await t.tap(find.text(label).last);
    await t.pumpAndSettle();
  }

  testWidgets(
    'Staff picker range boundaries presets and provisional dismissal',
    (t) async {
      await mount(t);
      expect(find.text('Clear dates'), findsNothing);
      expect(
        t.getTopLeft(find.text('This month')).dx,
        lessThan(t.getTopLeft(find.text('Last 14 days')).dx),
      );
      await tap(t, '1');
      await tap(t, '15');
      expect(find.textContaining('Choose up to 14 days'), findsOneWidget);
      expect(
        t
            .widget<FilledButton>(
              find.widgetWithText(FilledButton, 'Apply dates'),
            )
            .onPressed,
        isNull,
      );
      await tap(t, '14');
      expect(find.textContaining('14 days').last, findsOneWidget);
      await capture(t, 'range-light');
      await tap(t, 'Apply dates');
      expect(result!.start, DateTime(2026, 12));
      expect(result!.end, DateTime(2026, 12, 14));
      await t.tap(find.text('Open dates'));
      await t.pumpAndSettle();
      await tap(t, '8');
      await tap(t, '8');
      await tap(t, 'Apply dates');
      expect(HistoryPeriod.inclusiveDays(result!.start, result!.end), 1);
      await t.tap(find.text('Open dates'));
      await t.pumpAndSettle();
      await tap(t, 'All dates');
      await tap(t, 'Cancel');
      expect(result, isNull);
      await t.tap(find.text('Open dates'));
      await t.pumpAndSettle();
      await tap(t, 'All dates');
      await tap(t, 'Show all history');
      expect(result!.allDates, isTrue);
      await t.tap(find.text('Open dates'));
      await t.pumpAndSettle();
      await tap(t, 'Last 14 days');
      await tap(t, 'Apply dates');
      expect(HistoryPeriod.inclusiveDays(result!.start, result!.end), 14);
      expect(result!.end, HistoryPeriod.day(DateTime.now()));
    },
  );
  testWidgets('Staff picker year rollover popup range and drag', (t) async {
    await mount(t);
    await tap(t, '28');
    await t.tap(find.byTooltip('Next month'));
    await t.pumpAndSettle();
    expect(find.text('January'), findsOneWidget);
    expect(find.text('2027'), findsOneWidget);
    await tap(t, '5');
    expect(find.textContaining('9 days'), findsOneWidget);
    await tap(t, 'January');
    await capture(t, 'month-popup');
    await tap(t, 'Feb');
    await tap(t, '2027');
    await tap(t, '2028');
    await tap(t, 'View month');
    expect(result!.end, DateTime(2028, 2, 29));
    await t.tap(find.text('Open dates'));
    await t.pumpAndSettle();
    final gesture = await t.startGesture(t.getCenter(find.text('7').last));
    await t.pump(const Duration(milliseconds: 600));
    await gesture.moveTo(t.getCenter(find.text('10').last));
    await t.pump();
    await gesture.up();
    await t.pumpAndSettle();
    expect(find.textContaining('4 days').last, findsOneWidget);
    await tap(t, 'Cancel');
    expect(result, isNull);
  });
  for (final platform in [TargetPlatform.android, TargetPlatform.iOS]) {
    for (final dark in [false, true]) {
      for (final compact in [false, true]) {
        testWidgets(
          'Staff picker layout $platform dark=$dark compact=$compact',
          (t) async {
            await mount(
              t,
              size: compact ? const Size(320, 640) : const Size(430, 932),
              dark: dark,
              scale: compact ? 2 : 1,
              reduced: compact,
              platform: platform,
            );
            await t.ensureVisible(find.text('View month'));
            await t.pumpAndSettle();
            expect(t.takeException(), isNull);
            await t.ensureVisible(find.text('History period'));
            await t.pumpAndSettle();
            await capture(t, '${platform.name}-$dark-$compact');
            await t.tap(find.byTooltip('Close date picker'));
            await t.pumpAndSettle();
            expect(result, isNull);
          },
        );
      }
    }
  }
  testWidgets('Staff picker motion recording and rapid retarget', (t) async {
    await mount(t);
    var frame = 0;
    Future<void> frames(int count) async {
      for (var i = 0; i < count; i++) {
        await t.pump(const Duration(milliseconds: 33));
        await capture(t, 'frame-${(frame++).toString().padLeft(4, '0')}');
      }
    }

    await t.tap(find.text('Cancel'));
    await t.pumpAndSettle();
    await t.tap(find.text('Open dates'));
    await frames(9);
    await t.tap(find.byTooltip('Next month'));
    await frames(2);
    await t.tap(find.byTooltip('Previous month'));
    await frames(8);
    expect(find.text('December'), findsOneWidget);
    await t.tap(find.text('7').last);
    await frames(6);
    final pos = t.getCenter(find.text('8').last);
    await t.tap(find.text('18').last);
    await frames(10);
    expect(t.getCenter(find.text('8').last), pos);
    await t.tap(find.text('December'));
    await frames(6);
    await t.tap(find.text('Feb'));
    await frames(8);
    await t.tap(find.text('All dates'));
    await frames(6);
    await t.tap(find.text('Cancel'));
    await frames(9);
    expect(t.takeException(), isNull);
  });
}

import 'package:rab_staff/core/widgets/crew_spinner.dart';
import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rab_staff/core/widgets/home_header.dart';
import 'package:rab_staff/core/widgets/home_scroll_frame.dart';
import 'package:rab_staff/navigation/moving_tab_bar.dart';

void main() {
  for (final platform in [TargetPlatform.android, TargetPlatform.iOS]) {
    for (final contentHeight in [150.0, 1400.0]) {
      testWidgets('Home refresh indicator $platform height=$contentHeight', (
        tester,
      ) async {
        final done = Completer<void>();
        var calls = 0;
        await tester.pumpWidget(
          MaterialApp(
            theme: ThemeData(platform: platform),
            home: Scaffold(
              body: MediaQuery(
                data: const MediaQueryData(padding: EdgeInsets.only(top: 44)),
                child: HomeScrollFrame(
                  headerBuilder: (_) => const SizedBox(height: 80),
                  onRefresh: () {
                    calls++;
                    return done.future;
                  },
                  children: [SizedBox(height: contentHeight)],
                ),
              ),
            ),
          ),
        );
        final scroll = find.byType(SingleChildScrollView);
        await tester.dragFrom(
          tester.getTopLeft(scroll) + const Offset(100, 100),
          const Offset(0, 400),
        );
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 500));
        expect(calls, 1);
        expect(find.byType(CrewSpinner), findsNothing);
        done.complete();
        await tester.pumpAndSettle();
        expect(find.byType(CrewSpinner), findsNothing);
        expect(calls, 1);
        expect(tester.takeException(), isNull);
      });
    }
  }

  for (final platform in [TargetPlatform.android, TargetPlatform.iOS]) {
    for (final dark in [false, true]) {
      for (final reduced in [false, true]) {
        testWidgets(
          'fixed header and stable navigation $platform $dark $reduced',
          (tester) async {
            tester.view.physicalSize = const Size(393, 852);
            tester.view.devicePixelRatio = 1;
            addTearDown(tester.view.resetPhysicalSize);
            addTearDown(tester.view.resetDevicePixelRatio);
            var tab = 0;
            await tester.pumpWidget(
              MaterialApp(
                theme: ThemeData(
                  platform: platform,
                  brightness: dark ? Brightness.dark : Brightness.light,
                ),
                home: MediaQuery(
                  data: MediaQueryData(
                    size: const Size(393, 852),
                    padding: const EdgeInsets.only(top: 44, bottom: 24),
                    viewPadding: const EdgeInsets.only(top: 44, bottom: 24),
                    disableAnimations: reduced,
                  ),
                  child: StatefulBuilder(
                    builder: (context, update) => Scaffold(
                      extendBody: true,
                      body: HomeScrollFrame(
                        onRefresh: () async {},
                        headerBuilder: (collapse) => HomeHeader(
                          first: 'Staff',
                          greeting: 'morning',
                          initials: 'ST',
                          unread: 0,
                          mySpace: false,
                          onProfile: () {},
                          onNotifications: () {},
                          onSpaceChanged: (_) {},
                          collapse: collapse,
                        ),
                        children: [
                          for (var i = 0; i < 3; i++)
                            SizedBox(height: 100, child: Text('Card $i')),
                        ],
                      ),
                      bottomNavigationBar: MovingTabBar(
                        index: tab,
                        onSelected: (i) => update(() => tab = i),
                      ),
                    ),
                  ),
                ),
              ),
            );
            await tester.pumpAndSettle();
            final header = find.byKey(const ValueKey('staff-home-header'));
            final list = find.byKey(
              const PageStorageKey('schedule-home-scroll'),
            );
            final expanded = tester.getSize(header).height;
            final nav = find.byKey(const ValueKey('navigation-shell'));
            final navRect = tester.getRect(nav);
            if (platform == TargetPlatform.android) expect(navRect.width, 252);
            final scroll = tester
                .widget<SingleChildScrollView>(list)
                .controller!;
            expect(scroll.position.maxScrollExtent, 0);
            for (var repeat = 0; repeat < 3; repeat++) {
              await tester.fling(list, const Offset(0, -180), 1600);
              await tester.pumpAndSettle();
              expect(scroll.offset, 0);
              expect(tester.getSize(header).height, expanded);
              await tester.drag(header, const Offset(0, 100));
              await tester.pumpAndSettle();
              expect(tester.getSize(header).height, expanded);
              expect(tester.getRect(nav), navRect);
            }
            await tester.tap(find.byTooltip('Profile'));
            await tester.pump();
            await tester.pump(const Duration(milliseconds: 150));
            expect(tester.getRect(nav), navRect);
            await tester.pumpAndSettle();
            expect(tab, 3);
            for (var i = 0; i < 4; i++) {
              final size = tester.getSize(
                find.byKey(ValueKey('navigation-item-$i')),
              );
              expect(size.width, greaterThanOrEqualTo(48));
              expect(size.height, greaterThanOrEqualTo(48));
            }
            expect(tester.takeException(), isNull);
          },
        );
      }
    }
  }
}

import 'dart:async';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rab_staff/core/widgets/crew_spinner.dart';

void main() {
  testWidgets('sizes and strokes stay within requested bounds', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: Wrap(
            children: [
              CrewSpinner(size: 16),
              CrewSpinner(size: 32),
              CrewSpinner(size: 48, strokeWidth: 6),
            ],
          ),
        ),
      ),
    );
    expect(tester.getSize(find.byType(CrewSpinner).at(0)), const Size(16, 16));
    expect(tester.getSize(find.byType(CrewSpinner).at(2)), const Size(48, 48));
    await tester.pump(const Duration(milliseconds: 450));
    expect(
      tester
          .widget<RotationTransition>(find.byType(RotationTransition).first)
          .turns
          .value,
      greaterThan(0),
    );
    await tester.pumpWidget(const SizedBox());
    expect(tester.takeException(), isNull);
  });
  testWidgets('reduced motion has no repeating animation', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: MediaQuery(
          data: MediaQueryData(disableAnimations: true),
          child: CrewSpinner(),
        ),
      ),
    );
    await tester.pumpAndSettle();
    expect(
      tester
          .widget<RotationTransition>(find.byType(RotationTransition))
          .turns
          .value,
      0,
    );
    expect(tester.binding.hasScheduledFrame, isFalse);
  });
  testWidgets('silent refresh runs once and completes without an overlay', (
    tester,
  ) async {
    final done = Completer<void>();
    var calls = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: CrewRefreshIndicator(
            onRefresh: () {
              calls++;
              return done.future;
            },
            child: ListView(
              physics: const AlwaysScrollableScrollPhysics(),
              children: const [SizedBox(height: 100, child: Text('Content'))],
            ),
          ),
        ),
      ),
    );
    await tester.dragFrom(
      tester.getTopLeft(find.byType(ListView)) + const Offset(100, 100),
      const Offset(0, 400),
    );
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
    expect(calls, 1);
    expect(find.byType(CrewSpinner), findsNothing);
    await tester.dragFrom(
      tester.getTopLeft(find.byType(ListView)) + const Offset(100, 100),
      const Offset(0, 400),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    expect(calls, 1);
    done.complete();
    await tester.pumpAndSettle();
    expect(find.byType(CrewSpinner), findsNothing);
  });
}

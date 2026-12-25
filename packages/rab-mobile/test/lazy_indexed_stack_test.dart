import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rab_staff/navigation/lazy_indexed_stack.dart';

/// Audit F1: [LazyIndexedStack] builds a child on its first selection only and
/// keeps it (state included) once built.
class _Tab extends StatefulWidget {
  const _Tab(this.i, this.inits);
  final int i;
  final List<int> inits;
  @override
  State<_Tab> createState() => _TabState();
}

class _TabState extends State<_Tab> {
  @override
  void initState() {
    super.initState();
    widget.inits.add(widget.i);
  }

  @override
  Widget build(BuildContext context) => Text('tab ${widget.i}');
}

void main() {
  testWidgets('builds only the selected child, once, and keeps it', (
    tester,
  ) async {
    final inits = <int>[];
    final index = ValueNotifier(0);
    await tester.pumpWidget(
      Directionality(
        textDirection: TextDirection.ltr,
        child: ValueListenableBuilder<int>(
          valueListenable: index,
          builder: (_, selected, _) => LazyIndexedStack(
            index: selected,
            length: 4,
            builder: (_, i) => _Tab(i, inits),
          ),
        ),
      ),
    );
    expect(inits, [0]);
    expect(find.text('tab 2', skipOffstage: false), findsNothing);

    index.value = 2;
    await tester.pump();
    expect(inits, [0, 2]);
    expect(find.text('tab 2'), findsOneWidget);
    final built = tester.state(find.byType(_Tab));

    for (final i in [0, 2, 0, 2]) {
      index.value = i;
      await tester.pump();
    }
    expect(inits, [0, 2], reason: 'no child is built twice');
    expect(tester.state(find.byType(_Tab)), same(built));
    expect(find.text('tab 1', skipOffstage: false), findsNothing);
    expect(find.text('tab 3', skipOffstage: false), findsNothing);
  });
}

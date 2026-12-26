import 'package:flutter/widgets.dart';

/// An [IndexedStack] that builds each child only when it is first selected
/// (audit F1, owner M1).
///
/// Every bottom-tab shell used to build all of its tabs at sign-in, so a tab
/// nobody opened still fetched its data (the staff History tab walked the
/// whole attendance history; the Venue Manager History tab read every report
/// and its details). A tab that was never selected is an empty placeholder:
/// no widget, no `initState`, no request. Once selected it stays built, as
/// before, so switching back keeps its state and scroll position and does not
/// fetch again. The first read of a tab is therefore the person opening it,
/// and stays unmarked (owner I1: only automatic requests are background).
class LazyIndexedStack extends StatefulWidget {
  const LazyIndexedStack({
    super.key,
    required this.index,
    required this.length,
    required this.builder,
  });

  /// The selected child.
  final int index;

  /// The number of children.
  final int length;

  /// Builds child [i]; called only for children selected at least once.
  final Widget Function(BuildContext context, int i) builder;

  @override
  State<LazyIndexedStack> createState() => _LazyIndexedStackState();
}

class _LazyIndexedStackState extends State<LazyIndexedStack> {
  late final Set<int> _built = {widget.index};

  @override
  void didUpdateWidget(LazyIndexedStack oldWidget) {
    super.didUpdateWidget(oldWidget);
    _built.add(widget.index);
  }

  @override
  Widget build(BuildContext context) => IndexedStack(
    index: widget.index,
    children: [
      for (var i = 0; i < widget.length; i++)
        _built.contains(i)
            ? KeyedSubtree(key: ValueKey(i), child: widget.builder(context, i))
            : SizedBox.shrink(key: ValueKey(i)),
    ],
  );
}

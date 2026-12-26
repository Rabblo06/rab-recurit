import 'crew_spinner.dart';
import 'dart:math' as math;
import 'package:flutter/material.dart';
import '../../navigation/moving_tab_bar.dart';

/// Home stays stationary when its content fits. The viewport only has scroll
/// extent when small screens, long content or accessibility scaling require it.
/// No header gesture recognizer competes with the nested shift-card deck.
class HomeScrollFrame extends StatefulWidget {
  const HomeScrollFrame({
    super.key,
    required this.headerBuilder,
    required this.children,
    required this.onRefresh,
  });
  final Widget Function(double collapse) headerBuilder;
  final List<Widget> children;
  final Future<void> Function() onRefresh;
  @override
  State<HomeScrollFrame> createState() => _HomeScrollFrameState();
}

class _HomeScrollFrameState extends State<HomeScrollFrame> {
  final _scroll = ScrollController();
  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => CrewRefreshIndicator(
    onRefresh: widget.onRefresh,
    edgeOffset: MediaQuery.paddingOf(context).top,
    child: SingleChildScrollView(
      key: const PageStorageKey('schedule-home-scroll'),
      controller: _scroll,
      // Accept a refresh drag even when the fixed dashboard fits the viewport.
      physics: const AlwaysScrollableScrollPhysics(
        parent: ClampingScrollPhysics(),
      ),
      child: Padding(
        padding: EdgeInsets.only(
          bottom: Theme.of(context).platform == TargetPlatform.android
              ? MovingTabBar.androidOccupiedHeight(context) +
                    MovingTabBar.contentGap
              : 72 + math.max(8, MediaQuery.viewPaddingOf(context).bottom),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [widget.headerBuilder(0), ...widget.children],
        ),
      ),
    ),
  );
}

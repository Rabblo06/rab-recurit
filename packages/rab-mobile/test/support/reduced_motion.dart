import 'package:flutter_test/flutter_test.dart';

/// Runs every test in the calling file with the platform's Reduce Motion
/// setting on.
///
/// The login screen's living CF mark (`LoginBrandHeader`) loops for as long
/// as it is visible, so `pumpAndSettle` can never settle on the login screen
/// with animations on. The header, the opening splash and the auth sheets
/// all honour Reduce Motion, so flow tests (auth, routing, biometrics) use it
/// instead of fixed pump durations. Motion itself is covered by
/// `cf_opening_visual_test.dart` and `presentation_motion_test.dart`, which
/// do not call this.
void reduceMotionForEachTest() {
  setUp(() {
    TestWidgetsFlutterBinding.ensureInitialized()
            .platformDispatcher
            .accessibilityFeaturesTestValue =
        const FakeAccessibilityFeatures(disableAnimations: true);
  });
  tearDown(() {
    TestWidgetsFlutterBinding.ensureInitialized().platformDispatcher
        .clearAccessibilityFeaturesTestValue();
  });
}

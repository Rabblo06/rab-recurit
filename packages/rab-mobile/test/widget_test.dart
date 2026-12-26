import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';

import 'package:rab_staff/app.dart';
import 'package:rab_staff/core/auth/auth_provider.dart';
import 'support/reduced_motion.dart';

void main() {
  reduceMotionForEachTest();
  // flutter_secure_storage talks to a platform channel with no default
  // implementation in the widget-test environment — stub it to behave like
  // an empty store (no token persisted yet) instead of throwing
  // MissingPluginException.
  const channel = MethodChannel('plugins.it_nomads.com/flutter_secure_storage');
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, (call) async {
          if (call.method == 'read') return null;
          return null;
        });
  });

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(channel, null);
  });

  testWidgets(
    'shows the CF opening, then the sign-in form, for an unauthenticated visitor',
    (tester) async {
      await tester.pumpWidget(
        ChangeNotifierProvider(
          create: (_) => AuthProvider(),
          child: const RabApp(),
        ),
      );
      await tester.pumpAndSettle();

      // The owner's December flow goes straight from the CF opening to the
      // sign-in form: there is no Welcome / Get Started step any more.
      expect(find.text('Get Started'), findsNothing);
      expect(find.text('Sign In'), findsOneWidget);
    },
  );
}

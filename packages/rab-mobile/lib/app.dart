import 'core/widgets/crew_spinner.dart';
import 'dart:ui' as ui;
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'core/theme/schedule_tokens.dart';
import 'package:flutter/material.dart';
import 'package:provider/provider.dart';

import 'core/auth/auth_provider.dart';
import 'core/models/current_user.dart';
import 'core/push/push_registration_service.dart';
import 'core/realtime/realtime_connection_service.dart';
import 'features/venue_manager/venue_manager_provider.dart';
import 'features/venue_manager/venue_manager_screens.dart';
import 'navigation/console_entry_screen.dart';
import 'core/theme/tokens.dart';
import 'features/auth_flow/auth_flow_shell.dart';
import 'core/services/security_platform.dart';
import 'features/welcome/premium_splash.dart';
import 'features/home/attendance_provider.dart';
import 'core/offline_sync/offline_sync_client.dart';
import 'core/offline_sync/offline_sync_controller.dart';
import 'features/notifications/notifications_provider.dart';
import 'features/offers/offers_provider.dart';
import 'navigation/app_shell.dart';

class RabApp extends StatelessWidget {
  const RabApp({super.key});

  @override
  Widget build(BuildContext context) => const _RabMaterialApp();
}

class _RabMaterialApp extends StatefulWidget {
  const _RabMaterialApp();
  @override
  State<_RabMaterialApp> createState() => _RabMaterialAppState();
}

class _RabMaterialAppState extends State<_RabMaterialApp>
    with SingleTickerProviderStateMixin {
  bool _openingComplete = false;
  final _surfaceKey = GlobalKey();
  bool? _previousUnlocked;
  ui.Image? _loginFrame;
  double _loginHeaderHeight = 0;
  bool _transitioning = false;
  late final AnimationController _curtain =
      AnimationController(
        vsync: this,
        duration: const Duration(milliseconds: 2400),
      )..addStatusListener((status) {
        if (status == AnimationStatus.completed && mounted) {
          setState(() => _transitioning = false);
          _loginFrame?.dispose();
          _loginFrame = null;
        }
      });

  @override
  void initState() {
    super.initState();
    _curtain.value = 0;
  }

  @override
  void dispose() {
    _loginFrame?.dispose();
    _curtain.dispose();
    super.dispose();
  }

  void _beginHomeTransition() {
    final root = _surfaceKey.currentContext;
    void findHeader(Element e) {
      if (e.widget.key == const ValueKey('login-header')) {
        final box = e.findRenderObject();
        if (box is RenderBox && box.hasSize) {
          _loginHeaderHeight = box.size.height;
        }
      }
      e.visitChildren(findHeader);
    }

    if (root is Element) findHeader(root);
    final boundary = root?.findRenderObject();
    // Never a snapshot of a secure screen (setup key, recovery codes): the
    // white fallback is drawn instead.
    if (!SecureWindow.isActive &&
        boundary is RenderRepaintBoundary &&
        boundary.hasSize) {
      try {
        _loginFrame = boundary.toImageSync(pixelRatio: 1);
      } catch (_) {
        _loginFrame = null;
      }
    }
    _transitioning = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_transitioning) return;
      FocusManager.instance.primaryFocus?.unfocus();
      SystemChannels.textInput.invokeMethod<void>('TextInput.hide');
      _curtain.forward(from: 0);
    });
  }

  Widget _present(BuildContext context, Widget child) {
    if (!_transitioning) return child;
    final media = MediaQuery.of(context);
    if (media.disableAnimations) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _curtain.value = 1;
      });
      return child;
    }
    return Stack(
      fit: StackFit.expand,
      children: [
        ExcludeSemantics(child: IgnorePointer(child: child)),
        AnimatedBuilder(
          animation: _curtain,
          builder: (context, _) {
            final t = _curtain.value;
            final down = const Cubic(
              .76,
              0,
              .24,
              1,
            ).transform((t / .292).clamp(0.0, 1.0));
            final up = const Cubic(
              .76,
              0,
              .24,
              1,
            ).transform(((t - .646) / .354).clamp(0.0, 1.0));
            final start = _loginHeaderHeight > 0
                ? _loginHeaderHeight
                : media.size.height * .34;
            final height = t < .646
                ? start + (media.size.height - start) * down
                : media.size.height +
                      (HomeAppearance.headerHeight(media) - media.size.height) *
                          up;
            final radius = t < .646 ? 42 * (1 - down) : 29 * up;
            return AbsorbPointer(
              child: Stack(
                fit: StackFit.expand,
                children: [
                  if (t < .292)
                    Positioned.fill(
                      child: _loginFrame == null
                          ? const ColoredBox(color: Colors.white)
                          : RawImage(image: _loginFrame, fit: BoxFit.fill),
                    ),
                  Positioned(
                    left: 0,
                    right: 0,
                    top: 0,
                    height: height,
                    child: Container(
                      key: const ValueKey('login-home-curtain'),
                      decoration: BoxDecoration(
                        color: Color.lerp(
                          const Color(0xFF111113),
                          HomeAppearance.header(context),
                          up,
                        ),
                        borderRadius: BorderRadius.vertical(
                          bottom: Radius.circular(radius),
                        ),
                      ),
                      alignment: Alignment.center,
                      child: Opacity(
                        opacity: (1 - up).clamp(0.0, 1.0),
                        child: const SizedBox(
                          width: 52,
                          height: 52,
                          child: CustomPaint(
                            painter: PremiumCharacterPainter(),
                          ),
                        ),
                      ),
                    ),
                  ),
                ],
              ),
            );
          },
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final auth = context.watch<AuthProvider>();
    final unlocked = auth.canAccessAuthenticatedUi;
    if (_previousUnlocked == false &&
        unlocked &&
        auth.presentation == AppPresentation.staff) {
      _beginHomeTransition();
    }
    if (!unlocked && _transitioning) {
      _curtain.stop();
      _transitioning = false;
      _loginFrame?.dispose();
      _loginFrame = null;
    }
    _previousUnlocked = unlocked;
    return RepaintBoundary(
      key: _surfaceKey,
      child: MaterialApp(
        key: ValueKey(unlocked),
        title: 'Crewflow',
        onGenerateRoute: (settings) {
          final uri = Uri.tryParse(settings.name ?? '');
          if (uri?.host == 'login' || uri?.path == '/login') {
            return MaterialPageRoute<void>(
              settings: settings,
              builder: (_) => const _ReturnToLogin(),
            );
          }
          return MaterialPageRoute<void>(builder: (_) => const _RootGate());
        },
        debugShowCheckedModeBanner: false,
        theme: buildLightTheme(),
        darkTheme: buildDarkTheme(),
        themeMode: ThemeMode.system,
        // Wraps the app's single `Navigator`, not just its initial route, so
        // routes pushed with `Navigator.of(context).push(...)` (e.g. from
        // `HomeScreen` to `NotificationsScreen`/`OffersScreen`) still resolve
        // these providers. A `MultiProvider` placed inside `_RootGate` instead
        // sits *below* the `Navigator`; pushed routes land in its `Overlay` as
        // siblings of the calling route, not as its descendants, so they'd
        // miss providers scoped there — hence `ProviderNotFoundException` for
        // screens reached via push.
        builder: (context, child) {
          // Hide hover/long-press bubbles throughout mobile routes, retaining
          // tooltip semantics for screen readers.
          child = TooltipVisibility(visible: false, child: child!);
          final auth = context.watch<AuthProvider>();
          if (!auth.canAccessAuthenticatedUi) return _present(context, child);
          return MultiProvider(
            key: ValueKey('${auth.user!.id}:${auth.presentation.name}'),
            providers: [
              if (auth.presentation == AppPresentation.staff)
                ChangeNotifierProvider(create: (_) => OffersProvider(auth.api)),
              ChangeNotifierProvider(
                create: (_) => NotificationsProvider(auth.api),
              ),
              // M4 offline queue, per signed-in staff member (keyed by user id, disposed with this subtree on logout or
              // account switch). It never queues anything today: offline mode is off (owner HARD RULE) and the device
              // key signer is a placeholder (core/offline_sync/offline_config.dart).
              if (auth.presentation == AppPresentation.staff)
                ChangeNotifierProvider(
                  create: (_) => OfflineSyncController(
                    userId: auth.user!.id,
                    client: OfflineSyncClient(auth.api),
                  ),
                ),
              if (auth.presentation == AppPresentation.staff)
                ChangeNotifierProvider(
                  create: (context) => AttendanceProvider(
                    auth.api,
                    offline: context.read<OfflineSyncController>(),
                  ),
                ),
              if (auth.presentation == AppPresentation.venueManager)
                ChangeNotifierProvider(
                  create: (_) => VenueManagerProvider(auth.api, auth.user!.id),
                ),
              // Stage 5 / Phase C1b — one real-time connection per
              // authenticated session, torn down and recreated by this SAME
              // keyed subtree on logout/account switch. `lazy: false`: nothing
              // ever reads it before the shells do, so a lazy provider never
              // started at all. Safe while REALTIME_ENABLED=false: the server
              // answers 204 and the client stops after that one request.
              if (auth.presentation == AppPresentation.staff ||
                  auth.presentation == AppPresentation.venueManager)
                ChangeNotifierProvider(
                  lazy: false,
                  create: (context) => RealtimeConnectionService(
                    api: auth.api,
                    auth: auth,
                    offers: auth.presentation == AppPresentation.staff
                        ? context.read<OffersProvider>()
                        : null,
                    attendance: auth.presentation == AppPresentation.staff
                        ? context.read<AttendanceProvider>()
                        : null,
                    venueManager:
                        auth.presentation == AppPresentation.venueManager
                        ? context.read<VenueManagerProvider>()
                        : null,
                    notifications: context.read<NotificationsProvider>(),
                  ),
                ),
              // Stage 6 / Phase C1b — one push registration per authenticated
              // session, every presentation, created eagerly (registers only
              // when notification permission was already granted; Android with
              // Firebase configured only). Placed last so a notification can
              // ask the realtime client (when this presentation has one) to
              // reconcile.
              ChangeNotifierProvider(
                lazy: false,
                create: (context) {
                  final realtime = context.read<RealtimeConnectionService?>();
                  return PushRegistrationService(
                    api: auth.api,
                    notifications: context.read<NotificationsProvider>(),
                    onActivity: realtime?.reconcile,
                  );
                },
              ),
            ],
            child: _present(context, child),
          );
        },
        home: PremiumSplash(
          enabled: !unlocked && !_openingComplete,
          onComplete: () => _openingComplete = true,
          child: const _RootGate(),
        ),
      ),
    );
  }
}

/// Auth-gated root — mirrors the web console's `RequireAuth` and the
/// earlier Expo build's `Redirect` guards. Routes on `AuthProvider.phase`:
/// unauthenticated shows the existing login screen;
/// biometrics-enabled-and-within-window shows the biometric lock screen;
/// biometrics-enabled-but-expired shows a password login with a reauth
/// banner; a fresh password login on capable hardware offers biometric
/// setup once; must-reset-password shows the forced `SetPasswordScreen`;
/// fully authenticated shows the tab shell. `OffersProvider`/
/// `NotificationsProvider`/`AttendanceProvider` are provided by `RabApp`'s
/// `MaterialApp.builder` (keyed to the current session), not here, so they
/// stay visible to routes pushed on top of the shell.
class _RootGate extends StatelessWidget {
  const _RootGate();

  @override
  Widget build(BuildContext context) {
    final auth = context.watch<AuthProvider>();

    switch (auth.phase) {
      case AuthPhase.loading:
        return Scaffold(
          backgroundColor: context.colors.bgApp,
          body: Center(child: CrewSpinner(color: context.colors.accent)),
        );
      case AuthPhase.unauthenticated:
      case AuthPhase.biometricLocked:
      case AuthPhase.reauthRequired:
      case AuthPhase.offeringBiometricSetup:
      case AuthPhase.mustResetPassword:
        // One persistent shell handles all five of these — see
        // `AuthFlowShell`'s own doc comment for why they can't each be a
        // separate top-level screen anymore (the signature Welcome->Login
        // black-object morph and the shared black shell across Login/Set
        // Password/Biometric Setup both require one widget that survives
        // across phase changes, not a fresh screen per phase).
        return const AuthFlowShell();
      case AuthPhase.authenticated:
        if (!auth.canAccessAuthenticatedUi) return const AuthFlowShell();
        return switch (auth.presentation) {
          AppPresentation.staff => const AppShell(),
          AppPresentation.venueManager => const VenueManagerShell(),
          AppPresentation.manager ||
          AppPresentation.admin => const ConsoleEntryScreen(),
          AppPresentation.unsupported => const ConsoleEntryScreen(
            unsupported: true,
          ),
        };
    }
  }
}

class _ReturnToLogin extends StatefulWidget {
  const _ReturnToLogin();
  @override
  State<_ReturnToLogin> createState() => _ReturnToLoginState();
}

class _ReturnToLoginState extends State<_ReturnToLogin> {
  bool ready = false;
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      final auth = context.read<AuthProvider>();
      await auth.initialized;
      if (!mounted) return;
      // A sign-in mid-way through its second step (a code, setup, the recovery codes on screen), or one whose account
      // is still loading after the last step (#501 review L-A), is not interrupted either: the link is ignored and the
      // screen underneath stays.
      if (auth.secondFactorPending ||
          auth.secondFactorSessionHeld ||
          auth.signInFinishing) {
        final navigator = Navigator.of(context);
        if (navigator.canPop()) {
          navigator.pop();
          return;
        }
        setState(() => ready = true);
        return;
      }
      // CF-37: any app, web page or email can open `rab://login`. For someone already signed in (mid-shift, for example)
      // it must only bring the app forward, never sign them out. Signing out is always an explicit action in the app.
      if (!auth.isAuthenticated) {
        await auth.logout();
        await auth.completeWelcome();
      }
      if (mounted) setState(() => ready = true);
    });
  }

  @override
  Widget build(BuildContext context) => ready
      ? const _RootGate()
      : const Scaffold(body: Center(child: CrewSpinner()));
}

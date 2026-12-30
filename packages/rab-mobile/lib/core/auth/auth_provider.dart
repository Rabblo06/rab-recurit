import 'dart:async';

import 'package:flutter/widgets.dart';

import '../api/api_client.dart';
import '../models/current_user.dart';
import '../onboarding/onboarding_store.dart';
import 'biometric_authenticator.dart';
import 'biometric_config.dart';
import 'biometric_store.dart';

/// Drives `_RootGate`'s routing (see app.dart). `loading` while state is
/// being resolved; `biometricLocked`/`reauthRequired` are the two states a
/// device with biometrics enabled can land in on a fresh app open, before
/// any backend call happens; `offeringBiometricSetup` is shown exactly once
/// right after a fresh password login on hardware that supports it.
enum AppUnlockState { locked, unlocked }

/// Lane D (owner decision M10-1): thrown by [AuthProvider.login] when the server
/// answered `409 SECOND_FACTOR_REQUIRED`. NO session exists yet: nothing was
/// stored. The login sheet pushes `SecondFactorScreen`, which reads
/// [AuthProvider.secondFactorRequirement]:
///  - `verify`: the account has two-factor authentication and must enter a
///    code ([AuthProvider.verifySecondFactor]);
///  - `enroll` (owner 2026-12-26, like Twenty's PROVISION_REQUIRED): the
///    organisation requires two-factor and the account has none yet, so it is
///    set up right there ([AuthProvider.startSecondFactorEnrolment] →
///    [AuthProvider.confirmSecondFactorEnrolment] →
///    [AuthProvider.finishHeldSignIn]).
/// Also thrown by [AuthProvider.verifySecondFactor] when an issued recovery
/// code reset the factor and the server handed over a fresh `enroll`
/// challenge (tw-be contract §7.4b).
/// Either way [AuthProvider.cancelSecondFactor] abandons it.
class SecondFactorRequired implements Exception {
  const SecondFactorRequired();
  @override
  String toString() => 'SecondFactorRequired';
}

enum AuthPhase {
  loading,
  biometricLocked,
  reauthRequired,
  offeringBiometricSetup,
  unauthenticated,
  mustResetPassword,
  authenticated,
}

/// Session state for the whole app. `ChangeNotifierProvider` at the root
/// makes this available everywhere; screens read it via `context.watch` /
/// `context.read` rather than each screen owning its own auth logic.
class AuthProvider extends ChangeNotifier with WidgetsBindingObserver {
  /// Accepts injected collaborators so tests can substitute fakes —
  /// production call sites never pass any of these.
  AuthProvider({
    ApiClient? apiClient,
    BiometricAuthenticator? biometricAuthenticator,
    BiometricStore? biometricStore,
    OnboardingStore? onboardingStore,
    DateTime Function()? now,
  }) : api = apiClient ?? ApiClient(),
       _biometricAuthenticator =
           biometricAuthenticator ?? LocalAuthBiometricAuthenticator(),
       _biometricStore = biometricStore ?? BiometricStore(),
       _onboardingStore = onboardingStore ?? OnboardingStore(),
       _now = now ?? DateTime.now {
    WidgetsBinding.instance.addObserver(this);
    api.onSessionExpired = _handleSessionExpired;
    initialized = _init();
  }

  final ApiClient api;
  late final Future<void> initialized;
  final BiometricAuthenticator _biometricAuthenticator;
  final BiometricStore _biometricStore;
  final OnboardingStore _onboardingStore;
  final DateTime Function() _now;
  Timer? _deadlineTimer;
  bool _disposed = false;

  bool _loginPending = false;

  /// Lane D (M10-1): the pending sign-in's single-use challenge token, held in
  /// memory only (never persisted) until the code is verified or the step is
  /// cancelled. Its presence is the only "second factor pending" state.
  String? _pendingChallengeToken;
  bool get secondFactorPending => _pendingChallengeToken != null;

  /// `verify` or `enroll` for the pending challenge (null when none). The
  /// server decides it; this client never picks one.
  String? _pendingChallengeRequirement;
  String? get secondFactorRequirement =>
      _pendingChallengeToken == null ? null : _pendingChallengeRequirement;

  /// The server's login body (tokens included), held in MEMORY ONLY while a
  /// screen must be read before the app moves on: the recovery codes after a
  /// sign-in enrolment, or the "two-factor was turned off" notice after an
  /// issued recovery code (tw-be contract §7.4b). Stored as the session by
  /// [finishHeldSignIn]. Never persisted, logged or kept past a cancel /
  /// logout / new sign-in.
  Map<String, dynamic>? _heldSession;
  bool get secondFactorSessionHeld => _heldSession != null;

  /// True while a credential sign-in is being finished: tokens stored and
  /// `/auth/me` in flight ([_completeCredentialSession]). By then the pending
  /// challenge and any held session are already cleared, so without this the
  /// `rab://login` guard (app.dart `_ReturnToLogin`) would see nothing in
  /// progress and sign the person out mid-sign-in (#501 security review L-A).
  bool _finishingSignIn = false;
  bool get signInFinishing => _finishingSignIn;

  /// tw-be contract §7.4b: the server said an issued recovery code turned
  /// this account's two-factor off (`twoFactorTurnedOff: true`, on the 200 or
  /// on the 409 `enroll` that follows it). The screen says so; never silent.
  bool _twoFactorTurnedOff = false;
  bool get twoFactorTurnedOff => _twoFactorTurnedOff;
  bool _logoutPending = false;
  bool _biometricPending = false;
  int _sessionGeneration = 0;

  /// Read-only mirror of the identity epoch this provider already tracks
  /// internally (bumped on every `login()`/`logout()`) — exposed so
  /// `RealtimeConnectionService` can fence a live SSE stream against an
  /// identity change exactly the way `_request`'s own retry path already
  /// fences a token refresh, without this becoming a second, competing
  /// generation counter.
  int get sessionGeneration => _sessionGeneration;
  String? rememberedUserId;
  String? rememberedEmail;
  DateTime? loginCooldownUntil;
  AppPresentation get presentation =>
      user?.presentation ?? AppPresentation.unsupported;

  AuthPhase phase = AuthPhase.loading;
  CurrentUser? user;
  // Never persisted: each fresh provider/process starts locked.
  AppUnlockState _unlockState = AppUnlockState.locked;
  AppUnlockState get unlockState => _unlockState;
  bool get canAccessAuthenticatedUi =>
      user != null &&
      phase == AuthPhase.authenticated &&
      _unlockState == AppUnlockState.unlocked;
  bool biometricEnabledForCurrentUser = false;

  /// Device-level, not session-level — set once on the very first app open
  /// and never cleared by logout. Drives `AuthFlowShell`'s decision to show
  /// Welcome (only when this is still false) vs. going straight to Login.
  bool hasSeenWelcome = false;

  /// Called by `AuthFlowShell` once the user proceeds past Welcome.
  Future<void> completeWelcome() async {
    hasSeenWelcome = true;
    await _onboardingStore.setHasSeenWelcome();
    notifyListeners();
  }

  /// Kept for the handful of call sites that only care "is state resolved"
  /// / "do we have a user record".
  bool get isReady => phase != AuthPhase.loading;
  bool get isAuthenticated => user != null;

  Future<BiometricCapability> checkBiometricCapability() =>
      _biometricAuthenticator.getCapability();

  /// MOB-02 fix: the 90-day deadline is anchored to `lastFullAuthAt` (the
  /// most recent PASSWORD authentication), never to `confirmedAt` (the most
  /// recent NATIVE BIOMETRIC confirmation). Profile > Enable Biometric
  /// (`enableBiometric` below) can set `confirmedAt` to a moment well after
  /// the original password login — if the deadline were computed from
  /// `confirmedAt` instead, that re-confirmation would silently PUSH the
  /// 90-day boundary out further, exactly the "extend biometric trust
  /// without satisfying the password reauthentication policy" defect this
  /// phase closes. `confirmedAt` plays no part in the deadline itself — it's
  /// only ever an existence/liveness check ("has this binding ever passed a
  /// real biometric prompt, and is that record not obviously clock-tampered
  /// into the future"); `enableBiometric()`'s own upfront gate (below) is
  /// what stops a stale password-auth window from producing a fresh
  /// `confirmedAt` in the first place, so no separate cross-check against
  /// `lastFullAuthAt` is needed — and adding one here is actively wrong: a
  /// LATER password re-login legitimately advances `lastFullAuthAt` without
  /// touching `confirmedAt` at all (no new biometric prompt needed on a
  /// routine re-login), which would make any older confirmedAt spuriously
  /// "before" it.
  bool _bindingValid(DateTime? confirmedAt, DateTime? lastFullAuthAt) =>
      confirmedAt != null &&
      !confirmedAt.isAfter(_now()) &&
      _passwordAuthFresh(lastFullAuthAt);

  /// Whether `lastFullAuthAt` (a PASSWORD authentication timestamp) still
  /// satisfies the 90-day policy — the one check that gates both routine
  /// unlock (`_bindingValid` above) and a fresh Profile > Enable Biometric
  /// re-confirmation (`enableBiometric` below), so neither path can drift
  /// from the other.
  bool _passwordAuthFresh(DateTime? lastFullAuthAt) =>
      lastFullAuthAt != null &&
      !lastFullAuthAt.isAfter(_now()) &&
      _now().isBefore(
        lastFullAuthAt.add(const Duration(days: biometricFullReauthDays)),
      );

  Future<bool> _hasSession() async =>
      await api.getAccessToken() != null || await api.getRefreshToken() != null;

  Future<void> _init() async {
    await api.clearLegacyApplicationPreference();
    hasSeenWelcome = await _onboardingStore.getHasSeenWelcome();
    final remembered = await _biometricStore.getRememberedAccount();
    rememberedUserId = remembered?.userId;
    rememberedEmail = remembered?.email;
    if (!await _hasSession()) {
      _setPhase(AuthPhase.unauthenticated);
      notifyListeners();
      return;
    }
    final preference = await _biometricStore.getEnabledUserId();
    if (preference == null) {
      await _restore();
      return;
    }
    // Missing ownership/confirmation on legacy installations requires password.
    final owner = await api.getSessionUserId();
    if (owner == null ||
        owner != preference ||
        owner != rememberedUserId ||
        !_bindingValid(
          await _biometricStore.getBiometricConfirmedAt(),
          await _biometricStore.getLastFullAuthenticationAt(),
        ) ||
        !(await checkBiometricCapability()).isAvailable) {
      _setPhase(AuthPhase.reauthRequired);
    } else {
      _setPhase(AuthPhase.biometricLocked);
    }
    notifyListeners();
  }

  Future<void> _restore() async {
    try {
      await refreshUser();
    } catch (error) {
      user = null;
      if (error is ApiException &&
          (error.statusCode == 401 || error.statusCode == 403)) {
        await api.clearTokens();
      }
    }
    // A restored server identity is not proof of local presence.
    _setPhase(
      user == null ? AuthPhase.unauthenticated : AuthPhase.reauthRequired,
    );
    notifyListeners();
  }

  Future<void> refreshUser() async {
    final generation = _sessionGeneration;
    final data = await api.get('/auth/me');
    if (generation != _sessionGeneration) return;
    user = CurrentUser.fromJson(data as Map<String, dynamic>);
    notifyListeners();
  }

  AuthPhase _phaseAfterUserLoaded() {
    if (user == null) return AuthPhase.unauthenticated;
    if (_unlockState != AppUnlockState.unlocked) {
      return AuthPhase.reauthRequired;
    }
    return user!.mustResetPassword
        ? AuthPhase.mustResetPassword
        : AuthPhase.authenticated;
  }

  /// No organisation slug — `/auth/login` resolves the org from email +
  /// password alone (see AuthService.login's trade-off note server-side).
  /// Always followed by `refreshUser()` — `/auth/me` is the one route
  /// `MustResetPasswordGuard` exempts, so `user.mustResetPassword` is known
  /// either way and `_RootGate` can route to `SetPasswordScreen` instead of
  /// the main shell. A running shift timer or paid-hours figure must never
  /// render on a token that hasn't cleared that forced-reset gate.
  Future<void> login(String email, String password) async {
    if (_loginPending || _logoutPending) return;
    final until = loginCooldownUntil;
    if (until != null && until.isAfter(_now())) {
      throw ApiException(
        429,
        'Too many sign-in attempts. Please try again later.',
        retryAfterSeconds: until.difference(_now()).inSeconds + 1,
      );
    }
    _loginPending = true;
    final generation = ++_sessionGeneration;
    _clearPendingSecondFactor();
    try {
      final Map<String, dynamic> map;
      try {
        map =
            await api.post(
                  '/auth/login',
                  body: {'email': email, 'password': password},
                )
                as Map<String, dynamic>;
      } on ApiException catch (e) {
        if (e.statusCode == 409 && e.code == 'SECOND_FACTOR_REQUIRED') {
          if (generation != _sessionGeneration) return;
          await _handleSecondFactorChallenge(e);
        }
        if (e.statusCode == 409 && e.code == 'CLIENT_UPDATE_REQUIRED') {
          // Account security step 1 (P3): the server issued no challenge and no session; nothing is stored. Show the
          // server's readable message (screens come later).
          throw ApiException(
            409,
            e.message.trim().isNotEmpty
                ? e.message
                : 'Update Crewflow to sign in.',
            body: e.body,
          );
        }
        rethrow;
      }
      if (generation != _sessionGeneration) return;
      await _completeCredentialSession(map, generation);
    } on ApiException catch (e) {
      if (e.statusCode == 429) {
        loginCooldownUntil = _now().add(
          Duration(seconds: e.retryAfterSeconds ?? 60),
        );
      }
      rethrow;
    } finally {
      _loginPending = false;
    }
  }

  /// Lane D (M10-1), owner 2026-12-26. `verify` or `enroll` → keep the
  /// challenge in memory and hand over to the second-factor screen
  /// ([SecondFactorRequired]). Whether `enroll` ever reaches this app is the
  /// server's mobile policy (`AUTH_MFA_MOBILE_POLICY`, H67) and the
  /// `mfa-enrol` capability this build declares; this client only completes
  /// what it is given. Anything else FAILS CLOSED: the challenge is abandoned
  /// server-side and nothing is stored.
  Future<void> _handleSecondFactorChallenge(ApiException e) async {
    final token = e.body?['challengeToken'];
    final requirement = e.body?['requirement'];
    if (token is! String || token.isEmpty || token.length > 128) {
      throw ApiException(409, 'Unable to sign in right now. Please try again.');
    }
    if (requirement == 'verify' || requirement == 'enroll') {
      _pendingChallengeToken = token;
      _pendingChallengeRequirement = requirement as String;
      _heldSession = null;
      notifyListeners();
      throw const SecondFactorRequired();
    }
    try {
      await api.post(
        '/auth/mfa/challenge/cancel',
        body: {'challengeToken': token},
      );
    } catch (_) {
      // Best effort: an abandoned challenge also expires on its own (≤ 5 min).
    }
    throw ApiException(409, 'Unable to sign in right now. Please try again.');
  }

  void _clearPendingSecondFactor() {
    final held = _heldSession;
    _pendingChallengeToken = null;
    _pendingChallengeRequirement = null;
    _heldSession = null;
    _twoFactorTurnedOff = false;
    // A held session is live on the server: a dropped one is revoked.
    _revokeDiscarded(held);
  }

  /// Best-effort revoke of a server-issued session this app will not keep
  /// (review L2). Its tokens are never stored.
  void _revokeDiscarded(Map<String, dynamic>? session) {
    final access = session?['accessToken'];
    final refresh = session?['refreshToken'];
    final hasAccess = access is String && access.isNotEmpty;
    final hasRefresh = refresh is String && refresh.isNotEmpty;
    // Either token is enough (review N3): the server treats the refresh token
    // in the logout body as optional, and a refresh token alone is exchanged
    // once for a bearer that can log out.
    if (!hasAccess && !hasRefresh) return;
    unawaited(
      api.revokeUnstoredSession(
        accessToken: hasAccess ? access : null,
        refreshToken: hasRefresh ? refresh : null,
      ),
    );
  }

  static bool _usableTokens(Map<String, dynamic> map) =>
      map['accessToken'] is String &&
      (map['accessToken'] as String).isNotEmpty &&
      map['refreshToken'] is String &&
      (map['refreshToken'] as String).isNotEmpty;

  /// Codes that mean the server ended this challenge: drop it.
  static bool _challengeEnded(ApiException e) =>
      e.code == 'MFA_CHALLENGE_EXPIRED' ||
      e.code == 'MFA_CHALLENGE_EXHAUSTED' ||
      e.code == 'MFA_ALREADY_ENABLED' ||
      e.code == 'MFA_WRONG_STEP' ||
      (e.statusCode == 401 && e.code != 'MFA_CODE_INVALID');

  static ApiException _signInExpired() => ApiException(
    401,
    'Your sign-in expired. Please sign in again.',
    body: const {'code': 'MFA_CHALLENGE_EXPIRED'},
  );

  /// Setup at sign-in, step 1: the provisioning material for the pending
  /// `enroll` challenge (`otpauthUri`, `manualKey`; no QR on mobile). Bound by
  /// the server to this transport. Never stored.
  Future<Map<String, dynamic>> startSecondFactorEnrolment() async {
    final token = _pendingChallengeToken;
    if (token == null || _pendingChallengeRequirement != 'enroll') {
      throw _signInExpired();
    }
    try {
      return await api.post(
            '/auth/mfa/challenge/enrolment',
            body: {'challengeToken': token},
          )
          as Map<String, dynamic>;
    } on ApiException catch (e) {
      if (_challengeEnded(e)) {
        _clearPendingSecondFactor();
        notifyListeners();
      }
      rethrow;
    }
  }

  /// Setup at sign-in, step 2: the first code from the authenticator. On
  /// success the server enables the factor and answers with the login body plus
  /// the ten recovery codes (shown once). The session is NOT stored yet: it
  /// waits in memory until the person has saved the codes
  /// ([finishHeldSignIn]), so the app cannot move on past them.
  Future<List<String>> confirmSecondFactorEnrolment(String code) async {
    final token = _pendingChallengeToken;
    if (token == null || _pendingChallengeRequirement != 'enroll') {
      throw _signInExpired();
    }
    if (_loginPending || _logoutPending) {
      throw ApiException(409, 'Please wait a moment and try again.');
    }
    _loginPending = true;
    final generation = _sessionGeneration;
    try {
      final Map<String, dynamic> map;
      try {
        map =
            await api.post(
                  '/auth/mfa/challenge/enrolment/confirm',
                  body: {
                    'challengeToken': token,
                    'code': code.replaceAll(' ', ''),
                  },
                )
                as Map<String, dynamic>;
      } on ApiException catch (e) {
        // Superseded (cancel, logout, new sign-in): touch nothing.
        if (generation != _sessionGeneration) rethrow;
        if (_challengeEnded(e)) {
          _clearPendingSecondFactor();
          notifyListeners();
        }
        rethrow;
      }
      if (generation != _sessionGeneration) {
        // A late answer after a cancel / logout (review L1): never held,
        // never stored, and the session it carries is revoked.
        _revokeDiscarded(map);
        throw _signInExpired();
      }
      final codes = map['recoveryCodes'];
      if (!_usableTokens(map) ||
          codes is! List ||
          codes.isEmpty ||
          !codes.every((c) => c is String && c.isNotEmpty)) {
        _revokeDiscarded(map);
        _clearPendingSecondFactor();
        notifyListeners();
        throw ApiException(
          502,
          'We couldn’t finish signing you in. Please sign in again.',
        );
      }
      _pendingChallengeToken = null;
      _pendingChallengeRequirement = null;
      _heldSession = Map<String, dynamic>.from(map)..remove('recoveryCodes');
      notifyListeners();
      return codes.cast<String>().toList();
    } finally {
      _loginPending = false;
    }
  }

  /// The person saved the recovery codes (setup at sign-in, step 3) or read
  /// the "two-factor was turned off" notice: the session the server already
  /// issued becomes the stored session, exactly as a verified sign-in does.
  Future<void> finishHeldSignIn() async {
    final map = _heldSession;
    if (map == null) throw _signInExpired();
    if (_loginPending || _logoutPending) return;
    _loginPending = true;
    final generation = ++_sessionGeneration;
    try {
      _heldSession = null;
      _twoFactorTurnedOff = false;
      final bool completed;
      try {
        completed = await _completeCredentialSession(map, generation);
      } catch (_) {
        // `/auth/me` failed: the local copy is wiped; revoke the server's.
        _revokeDiscarded(map);
        rethrow;
      }
      if (!completed) _revokeDiscarded(map);
    } finally {
      _loginPending = false;
    }
  }

  /// Lane D (M10-1): finishes a challenged sign-in with the six-digit code (or a
  /// recovery code). The server binds the challenge to this transport (the
  /// mobile header), counts attempts, and refuses replays; this client only
  /// relays. A wrong code keeps the step open; an expired/used challenge ends it.
  Future<void> verifySecondFactor(String code) async {
    final token = _pendingChallengeToken;
    if (token == null) {
      throw ApiException(401, 'Your sign-in expired. Please sign in again.');
    }
    // An `enroll` challenge has no factor to verify yet (#501 review I-2): never
    // send its token to /verify.
    if (_pendingChallengeRequirement != 'verify') throw _signInExpired();
    if (_loginPending || _logoutPending) return;
    _loginPending = true;
    final generation = ++_sessionGeneration;
    try {
      final Map<String, dynamic> map;
      try {
        map =
            await api.post(
                  '/auth/mfa/challenge/verify',
                  body: {
                    'challengeToken': token,
                    'code': code.replaceAll(' ', ''),
                  },
                )
                as Map<String, dynamic>;
      } on ApiException catch (e) {
        // Superseded (cancel, logout, new sign-in): touch nothing.
        if (generation != _sessionGeneration) rethrow;
        // tw-be contract §7.4b: an issued recovery code reset the factor and the
        // organisation requires one, so the server hands over a NEW challenge
        // that can only enrol. Nothing was issued; continue as setup.
        if (e.statusCode == 409 && e.code == 'SECOND_FACTOR_REQUIRED') {
          final next = e.body?['challengeToken'];
          if (e.body?['requirement'] == 'enroll' &&
              next is String &&
              next.isNotEmpty &&
              next.length <= 128) {
            _pendingChallengeToken = next;
            _pendingChallengeRequirement = 'enroll';
            _twoFactorTurnedOff = e.body?['twoFactorTurnedOff'] == true;
            notifyListeners();
            throw const SecondFactorRequired();
          }
          _clearPendingSecondFactor();
          notifyListeners();
          rethrow;
        }
        // The server ended the challenge (expired / used up / wrong step): drop
        // it. A wrong code, the attempt cooldown, a timeout or a server error
        // say nothing about the challenge, so keep it; the server stays the
        // authority on the next attempt.
        final keep =
            e.code == 'MFA_CODE_INVALID' ||
            e.statusCode == 429 ||
            e.statusCode == 408 ||
            e.statusCode >= 500;
        if (!keep) {
          _clearPendingSecondFactor();
          notifyListeners();
        }
        rethrow;
      }
      if (generation != _sessionGeneration) {
        // A late answer after a cancel / logout (review L1): never held or
        // stored; the session it carries is revoked.
        _revokeDiscarded(map);
        return;
      }
      _clearPendingSecondFactor();
      if (map['twoFactorTurnedOff'] == true) {
        // Signed in with an issued recovery code; two-factor is now off. Hold
        // the session until the person has read that ([finishHeldSignIn]).
        if (!_usableTokens(map)) {
          notifyListeners();
          throw ApiException(
            502,
            'We couldn’t finish signing you in. Please sign in again.',
          );
        }
        _heldSession = Map<String, dynamic>.from(map);
        _twoFactorTurnedOff = true;
        notifyListeners();
        return;
      }
      final bool completed;
      try {
        completed = await _completeCredentialSession(map, generation);
      } catch (_) {
        // `/auth/me` failed (#505 review M1, Android twin): the local copy is
        // wiped; end the server's session too.
        _revokeDiscarded(map);
        rethrow;
      }
      if (!completed) {
        // Superseded while the account loaded: never kept, so revoked. Not
        // `user == null`: after a restore into reauthRequired `user` still
        // holds the earlier account (re-review item 4).
        _revokeDiscarded(map);
      }
    } finally {
      _loginPending = false;
    }
  }

  /// "Back" on the code step: abandons the challenge (server-side, best effort)
  /// and any held session (revoked). A request still in flight for it can no
  /// longer hold or store anything (review L1).
  Future<void> cancelSecondFactor() async {
    final token = _pendingChallengeToken;
    ++_sessionGeneration;
    _clearPendingSecondFactor();
    notifyListeners();
    if (token == null) return;
    try {
      await api.post(
        '/auth/mfa/challenge/cancel',
        body: {'challengeToken': token},
      );
    } catch (_) {
      // Best effort: the challenge expires on its own.
    }
  }

  /// The one place a credential sign-in (password, or password + second
  /// factor) becomes a stored session — tokens, `/auth/me`, remembered account.
  ///
  /// Returns true only once the sign-in finished. Anything short of that wipes
  /// the stored pair unconditionally: comparing token values is not enough,
  /// because a 401 on `/auth/me` refreshes and rewrites the pair (#505/#501
  /// re-review item 1), and `user` can still hold an earlier account restored
  /// into reauthRequired (item 4). No other sign-in can write tokens meanwhile:
  /// every caller holds `_loginPending`.
  Future<bool> _completeCredentialSession(
    Map<String, dynamic> map,
    int generation,
  ) async {
    bool tokensWritten = false;
    bool completed = false;
    _finishingSignIn = true;
    try {
      await api.storeTokens(
        map['accessToken'] as String,
        map['refreshToken'] as String,
      );
      tokensWritten = true;
      final current = CurrentUser.fromJson(
        await api.get('/auth/me') as Map<String, dynamic>,
      );
      if (generation != _sessionGeneration) return false;
      user = current;
      await api.setSessionUserId(current.id);
      await _biometricStore.setRememberedAccount(current.id, current.email);
      rememberedUserId = current.id;
      rememberedEmail = current.email;
      await _afterFreshCredentialAuth();
      completed = generation == _sessionGeneration;
      return completed;
    } finally {
      _finishingSignIn = false;
      if (tokensWritten && !completed) await api.clearTokens();
    }
  }

  /// Password auth records identity; only native confirmation creates trust.
  Future<void> _afterFreshCredentialAuth() async {
    // The anchor as it stood BEFORE this login — used below to judge whether
    // the EXISTING confirmedAt is still within policy. Using the brand-new
    // timestamp we're about to write instead would be a tautology (any
    // pre-existing confirmedAt is always "before" a timestamp computed this
    // instant), which would force a fresh biometric confirmation on every
    // single password login even when the existing one is still genuinely
    // fresh — not what MOB-02 asks for; MOB-02 is about `enableBiometric()`
    // (below) silently resetting this anchor, not about routine re-logins.
    final priorFullAuthAt = await _biometricStore.getLastFullAuthenticationAt();
    await _biometricStore.setLastFullAuthenticationAt(_now());
    final preference = await _biometricStore.getEnabledUserId();
    final valid =
        preference == user!.id &&
        _bindingValid(
          await _biometricStore.getBiometricConfirmedAt(),
          priorFullAuthAt,
        );
    if (!valid) await _biometricStore.clearEnabledUserId();
    biometricEnabledForCurrentUser = false;
    _unlockState = AppUnlockState.unlocked;
    if (user!.mustResetPassword) {
      _setPhase(AuthPhase.mustResetPassword);
    } else {
      final available = (await checkBiometricCapability()).isAvailable;
      biometricEnabledForCurrentUser = valid && available;
      _setPhase(
        available && !valid
            ? AuthPhase.offeringBiometricSetup
            : AuthPhase.authenticated,
      );
    }
    notifyListeners();
  }

  /// Called from the post-login setup prompt. `enable: true` runs one live
  /// biometric check to confirm the sensor actually works before persisting
  /// anything; `enable: false` ("Not Now") writes nothing and just proceeds
  /// — biometrics can always be turned on later from Profile > Security.
  /// Returns the live check's outcome (null when `enable` was false) so the
  /// caller can react — e.g. showing the "$biometricLabel not available"
  /// dialog when the sensor turns out unavailable, rather than silently
  /// continuing.
  Future<BiometricOutcome?> completeBiometricSetup({
    required bool enable,
  }) async {
    if (phase != AuthPhase.offeringBiometricSetup ||
        user == null ||
        user!.mustResetPassword ||
        _biometricPending) {
      return null;
    }
    final generation = _sessionGeneration;
    final id = user!.id;
    _biometricPending = true;
    BiometricOutcome? outcome;
    try {
      if (enable) {
        outcome = await _biometricAuthenticator.authenticate(
          reason: 'Confirm biometric login for rab',
        );
        if (outcome == BiometricOutcome.success) {
          if (generation != _sessionGeneration || user?.id != id) {
            return outcome;
          }
          await _biometricStore.confirmBiometric(id, _now());
          biometricEnabledForCurrentUser = true;
        }
      }
      if (generation == _sessionGeneration &&
          user?.id == id &&
          (!enable || outcome == BiometricOutcome.success)) {
        _setPhase(AuthPhase.authenticated);
        notifyListeners();
      }
      return outcome;
    } finally {
      _biometricPending = false;
    }
  }

  /// The returning-user unlock flow: a local biometric success only ever
  /// gates whether the app *attempts* the real `/auth/me` call — the
  /// backend's answer is what actually decides. A revoked/expired session,
  /// disabled account, etc. all still deny access even after local success.
  Future<BiometricOutcome> attemptBiometricRestore() async {
    if (phase != AuthPhase.biometricLocked || _biometricPending) {
      return BiometricOutcome.cancelled;
    }
    _biometricPending = true;
    final generation = _sessionGeneration;
    try {
      if (!await _canUnlock()) return BiometricOutcome.notAvailable;
      final outcome = await _biometricAuthenticator.authenticate(
        reason: 'Unlock rab to continue',
      );
      if (generation != _sessionGeneration) return BiometricOutcome.cancelled;
      if (outcome != BiometricOutcome.success) return outcome;
      if (!await _canUnlock()) return BiometricOutcome.notAvailable;
      final current = CurrentUser.fromJson(
        await api.get('/auth/me') as Map<String, dynamic>,
      );
      if (generation != _sessionGeneration) return BiometricOutcome.cancelled;
      if (!await _canUnlock()) return BiometricOutcome.notAvailable;
      if (current.id != rememberedUserId ||
          current.id != await api.getSessionUserId()) {
        await api.clearTokens();
        _handleSessionExpired();
        return BiometricOutcome.failed;
      }
      user = current;
      _unlockState = AppUnlockState.unlocked;
      biometricEnabledForCurrentUser = true;
      _setPhase(_phaseAfterUserLoaded());
      notifyListeners();
      return BiometricOutcome.success;
    } catch (error) {
      if (generation != _sessionGeneration) return BiometricOutcome.cancelled;
      if (error is ApiException &&
          (error.statusCode == 401 || error.statusCode == 403)) {
        await api.clearTokens();
        _handleSessionExpired();
      }
      // Connectivity failures keep the session/preference available for retry.
      return BiometricOutcome.error;
    } finally {
      _biometricPending = false;
    }
  }

  Future<bool> _canUnlock() async {
    if (!await _hasSession()) {
      _handleSessionExpired();
      return false;
    }
    final preference = await _biometricStore.getEnabledUserId();
    final owner = await api.getSessionUserId();
    if (preference == null ||
        owner != preference ||
        owner != rememberedUserId ||
        !_bindingValid(
          await _biometricStore.getBiometricConfirmedAt(),
          await _biometricStore.getLastFullAuthenticationAt(),
        )) {
      user = null;
      biometricEnabledForCurrentUser = false;
      _setPhase(AuthPhase.reauthRequired);
      notifyListeners();
      return false;
    }
    if (!(await checkBiometricCapability()).isAvailable) {
      fallBackToPassword();
      return false;
    }
    return true;
  }

  /// "Use password instead" on the lock screen — leaves stored tokens and
  /// the biometric enablement flag untouched (the user may still succeed
  /// biometrically next time); just routes back to the normal Welcome/Login
  /// flow for this app open.
  void fallBackToPassword() {
    _setPhase(AuthPhase.unauthenticated);
    notifyListeners();
  }

  /// Profile > Security toggle.
  ///
  /// MOB-02: gated on the age of the last PASSWORD authentication before the
  /// native biometric challenge is even attempted. Without this check, a
  /// successful re-confirmation here would `confirmBiometric()` with a fresh
  /// timestamp while `lastFullAuthenticationAt` stays stale — `_bindingValid`
  /// would then read that fresh `confirmedAt` as if the 90-day window had
  /// just restarted, when no real password reauthentication occurred. The
  /// deadline is only ever allowed to move by an actual password login.
  Future<bool> enableBiometric() async {
    if (phase != AuthPhase.authenticated || user == null || _biometricPending) {
      return false;
    }
    if (!_passwordAuthFresh(
      await _biometricStore.getLastFullAuthenticationAt(),
    )) {
      return false;
    }
    final generation = _sessionGeneration;
    final id = user!.id;
    _biometricPending = true;
    try {
      final outcome = await _biometricAuthenticator.authenticate(
        reason: 'Confirm biometric login for rab',
      );
      if (outcome != BiometricOutcome.success ||
          generation != _sessionGeneration ||
          user?.id != id) {
        return false;
      }
      await api.setSessionUserId(id);
      await _biometricStore.setRememberedAccount(id, user!.email);
      rememberedUserId = id;
      rememberedEmail = user!.email;
      await _biometricStore.confirmBiometric(id, _now());
      biometricEnabledForCurrentUser = true;
      notifyListeners();
      unawaited(_enforceDeadlineIfAuthenticated());
      return true;
    } finally {
      _biometricPending = false;
    }
  }

  Future<void> disableBiometric() async {
    await _biometricStore.clearEnabledUserId();
    biometricEnabledForCurrentUser = false;
    notifyListeners();
    unawaited(_enforceDeadlineIfAuthenticated());
  }

  /// Always succeeds from the caller's point of view regardless of whether
  /// the email matches a real account — no enumeration (mirrors the web
  /// ForgotPassword flow).
  Future<void> forgotPassword(String email) async {
    await api.post('/auth/forgot-password', body: {'email': email});
  }

  /// Completes the forced-reset flow — only callable while
  /// `user.mustResetPassword` is still true (server-enforced via
  /// `AuthService.setPassword`, same rule as the web SetPassword screen).
  /// Success stays on the setup screen; explicit return requires a new login.
  Future<void> setPassword(String newPassword) async {
    await api.post('/auth/set-password', body: {'newPassword': newPassword});
    // Keep the setup screen mounted until the user explicitly returns to login.
  }

  Future<void> logout() async {
    if (_logoutPending) return;
    _logoutPending = true;
    ++_sessionGeneration;
    _clearPendingSecondFactor();
    user = null;
    biometricEnabledForCurrentUser = false;
    _setPhase(AuthPhase.unauthenticated);
    notifyListeners();
    // Revokes the refresh token family server-side — clearing local storage
    // alone would just make this device forget a session still valid
    // everywhere else.
    try {
      final refreshToken = await api.getRefreshToken();
      if (refreshToken != null) {
        await api
            .post('/auth/logout', body: {'refreshToken': refreshToken})
            .timeout(const Duration(seconds: 10));
      }
    } catch (_) {
      // Best-effort: still clear the local session even if the revoke call fails.
    }
    await api.clearTokens();
    await api.clearLegacyApplicationPreference();
    // Normal logout preserves the remembered account and account-owned trust.
    _logoutPending = false;
    user = null;
    biometricEnabledForCurrentUser = false;
    _setPhase(AuthPhase.unauthenticated);
    notifyListeners();
  }

  /// Owner rules R.1: the server already ended every session of the account
  /// (turning off your own two-factor answers `{signedOut: true}`). Drops the stored session locally and sends nothing:
  /// the refresh token family is already revoked, so a `/auth/logout` would
  /// only be refused. Like [logout], it keeps the remembered account, and it is
  /// not shown as an expired session.
  Future<void> endSessionEndedByServer() async {
    if (_logoutPending) return;
    _logoutPending = true;
    ++_sessionGeneration;
    _pendingChallengeToken = null;
    user = null;
    biometricEnabledForCurrentUser = false;
    _setPhase(AuthPhase.unauthenticated);
    notifyListeners();
    try {
      await api.clearTokens();
      await api.clearLegacyApplicationPreference();
    } finally {
      _logoutPending = false;
    }
    user = null;
    biometricEnabledForCurrentUser = false;
    _setPhase(AuthPhase.unauthenticated);
    notifyListeners();
  }

  void _handleSessionExpired() {
    user = null;
    biometricEnabledForCurrentUser = false;
    // Initialization owns its final notification after storage cleanup finishes.
    if (phase == AuthPhase.loading) return;
    _setPhase(AuthPhase.unauthenticated);
    notifyListeners();
  }

  /// MOB-01 — the one place (shared across every presentation: staff, venue
  /// manager, manager) that keeps the 90-day full-credential deadline
  /// enforced while the app stays authenticated. Re-entered every time
  /// `_setPhase` runs, so entering `authenticated` starts the check/timer
  /// and leaving it (logout, session expiry, falling back to password, a
  /// failed unlock) cancels the timer automatically — no separate
  /// bookkeeping needed at each of those call sites. The two triggers, per
  /// Phase 10's "use the existing lifecycle architecture, don't scatter
  /// observers" instruction: `didChangeAppLifecycleState` below (deadline
  /// passed while backgrounded/killed) and exactly one scheduled `Timer`
  /// (deadline passes while the app stays open and foregrounded).
  ///
  /// Scoped to `biometricEnabledForCurrentUser` — this mirrors exactly which
  /// sessions `_bindingValid`/`_canUnlock()` already gate: a user who never
  /// enabled biometrics never goes through those checks either, and their
  /// session validity is already fully governed by the server-side refresh
  /// token family's own `family_expires_at` (same 90-day policy, enforced on
  /// the next real API call — see `SessionValidityService` server-side).
  /// Enforcing this a second time, client-side, for a plain token-restore
  /// session would force a reauth this population was never meant to hit.
  Future<void> _enforceDeadlineIfAuthenticated() async {
    if (_disposed) return;
    _deadlineTimer?.cancel();
    _deadlineTimer = null;
    if (phase != AuthPhase.authenticated || !biometricEnabledForCurrentUser) {
      return;
    }
    final lastFullAuthAt = await _biometricStore.getLastFullAuthenticationAt();
    // Disposed (or moved on) while awaiting the storage read above — without
    // this check, a provider disposed mid-read would have nothing left to
    // cancel the Timer this function is about to create, leaking it past
    // the widget tree's lifetime.
    if (_disposed || phase != AuthPhase.authenticated) return;
    if (!_passwordAuthFresh(lastFullAuthAt)) {
      user = null;
      biometricEnabledForCurrentUser = false;
      _setPhase(AuthPhase.reauthRequired);
      notifyListeners();
      return;
    }
    final deadline = lastFullAuthAt!.add(
      const Duration(days: biometricFullReauthDays),
    );
    _deadlineTimer = Timer(deadline.difference(_now()), () {
      unawaited(_enforceDeadlineIfAuthenticated());
    });
  }

  void _setPhase(AuthPhase newPhase) {
    if (newPhase == AuthPhase.loading ||
        newPhase == AuthPhase.unauthenticated ||
        newPhase == AuthPhase.reauthRequired ||
        newPhase == AuthPhase.biometricLocked) {
      _unlockState = AppUnlockState.locked;
    }
    phase = newPhase;
    unawaited(_enforceDeadlineIfAuthenticated());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      unawaited(_enforceDeadlineIfAuthenticated());
    }
  }

  @override
  void dispose() {
    _disposed = true;
    WidgetsBinding.instance.removeObserver(this);
    _deadlineTimer?.cancel();
    super.dispose();
  }
}

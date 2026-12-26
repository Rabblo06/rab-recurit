/// `POST /auth/mfa/enrolment` → the provisioning material. Mobile shows no QR
/// (owner decision): the `otpauth://` URI is handed to an authenticator on this
/// phone and the manual key is the fallback. Held in memory by the setup
/// screen only; never stored or logged.
class EnrolmentMaterial {
  const EnrolmentMaterial({required this.otpauthUri, required this.manualKey});
  final String otpauthUri;
  final String manualKey;

  factory EnrolmentMaterial.fromJson(Map<String, dynamic> json) =>
      EnrolmentMaterial(
        otpauthUri: json['otpauthUri'] as String? ?? '',
        manualKey: json['manualKey'] as String? ?? '',
      );

  /// The account label inside the URI (`otpauth://totp/Issuer:account?...`),
  /// i.e. what the authenticator will list. Null when it can't be read.
  String? get accountName {
    final uri = Uri.tryParse(otpauthUri);
    if (uri == null || uri.pathSegments.isEmpty) return null;
    final label = Uri.decodeComponent(uri.pathSegments.last);
    final colon = label.indexOf(':');
    final account = (colon >= 0 ? label.substring(colon + 1) : label).trim();
    return account.isEmpty ? null : account;
  }

  /// The setup key as an authenticator expects it (no grouping spaces).
  String get compactKey => manualKey.replaceAll(RegExp(r'\s+'), '');
}

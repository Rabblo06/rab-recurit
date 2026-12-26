/// Whether the API this build talks to supports the Send Shift extensions:
/// a party name on the staffing request, a job role per requested person,
/// and Venue Manager role creation (`POST /shifts/request/roles`).
///
/// OFF by default. The API on main does not have these yet, and it rejects
/// any body field a DTO does not declare with a 400 (`forbidNonWhitelisted`).
/// While OFF, Send Shift hides the party-name field, the per-person role
/// buttons and "Add role", and sends only the payload main's API accepts
/// (`SubmitShiftRequestDto` / `RequestedStaffTimeDto` as they are on main).
/// Nothing is faked: the hidden controls are simply not offered.
///
/// TODO(backend): turn this on (or build with
/// `--dart-define=SEND_SHIFT_PARTY_AND_ROLES=true`) once the request
/// party-name / assignment-role backend is merged to main: migration
/// `RequestPartyAndAssignmentRoles`, the `partyName` and per-person
/// `jobRoleId` DTO fields, and `POST /shifts/request/roles`. That backend is
/// being ported in a separate PR whose SQL is awaiting owner review.
const bool sendShiftPartyAndRolesEnabled = bool.fromEnvironment(
  'SEND_SHIFT_PARTY_AND_ROLES',
  defaultValue: false,
);

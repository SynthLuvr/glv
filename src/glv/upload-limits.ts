const MB = 1024 * 1024;

// The upload size family in one place: the server's enforcement, the
// client-side pre-check, and the user-facing copy (OpenAPI description,
// proxy-413 hint) all derive from these, so a change cannot leave one
// layer behind.
const MAX_FILE_MB = 200;
const MAX_TOTAL_MB = 200;

// The multipart body carries the form fields on top of the files, and the
// framework answers an over-limit body with a bare 413 before saveUploads
// can give its friendlier per-file/total errors — the headroom above the
// total limit keeps those errors reachable.
const BODY_LIMIT_MB = MAX_TOTAL_MB + 10;

const MAX_FILE_BYTES = MAX_FILE_MB * MB;
const MAX_TOTAL_BYTES = MAX_TOTAL_MB * MB;
const BODY_LIMIT_BYTES = BODY_LIMIT_MB * MB;

export {
  BODY_LIMIT_BYTES,
  BODY_LIMIT_MB,
  MAX_FILE_BYTES,
  MAX_FILE_MB,
  MAX_TOTAL_BYTES,
  MAX_TOTAL_MB,
};

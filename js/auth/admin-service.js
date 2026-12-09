// Admin actions that reach the papers Worker need a real sign-in from the
// last 30 minutes (#1043, worker/adminSession.js). The client re-confirms a
// little earlier, at 25 minutes, so a click is not refused for a few seconds
// of difference. It applies the Worker's skew rule too: an auth time more
// than five minutes in the future counts as stale, so a browser clock running
// slow still gets the popup instead of a silent refusal. Once a re-sign-in
// succeeds on this device, the next 25 minutes trust it on this device's own
// clock. Otherwise a skewed clock would re-prompt on every click, because
// Google stamps auth_time with its own clock.
export const ADMIN_REAUTH_AFTER_MS = 25 * 60 * 1000;
export const ADMIN_FUTURE_SKEW_MS = 5 * 60 * 1000;

export function adminSignInIsRecent({ authTimeMs, nowMs, lastReauthAtMs = null }) {
  if (Number.isFinite(lastReauthAtMs)) {
    const sinceReauth = nowMs - lastReauthAtMs;
    if (sinceReauth >= 0 && sinceReauth < ADMIN_REAUTH_AFTER_MS) return true;
  }
  if (!Number.isFinite(authTimeMs)) return false;
  const age = nowMs - authTimeMs;
  return age >= -ADMIN_FUTURE_SKEW_MS && age < ADMIN_REAUTH_AFTER_MS;
}

export function installAdminAccessHooks({ isAdminUser }) {
  window._shohoj_isPaperAdmin = function() {
    return isAdminUser();
  };

  window._shohoj_isAdmin = function() {
    return isAdminUser();
  };
}

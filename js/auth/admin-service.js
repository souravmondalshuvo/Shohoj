// #1043: recent = within 25 min (the Worker allows 30), not >5 min in the
// future (Worker skew rule), or re-confirmed on this device in the last 25 min
// (so a skewed clock doesn't re-prompt). Rationale: worker/adminSession.js.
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

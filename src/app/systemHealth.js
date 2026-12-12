export function sourceStatusLabel(source) {
  if (!source) return "Awaiting";
  if (source.enabled === false) return "Disabled";
  const status = String(source.status || "unknown").toLowerCase();
  if (status === "active") return "Active";
  if (status === "degraded") return "Degraded";
  if (status === "unavailable") return "Unavailable";
  if (["stale", "failed", "disconnected", "connecting", "not configured"].includes(status)) return status[0].toUpperCase() + status.slice(1);
  return "Awaiting";
}

export function sourceHealthTitle(label, source) {
  if (!source) return `${label}: awaiting first source check`;
  const lastCheck = source.last_failed_pull || source.last_successful_pull;
  const details = [
    `${label}: ${sourceStatusLabel(source)}`,
    lastCheck ? `last checked ${new Date(lastCheck).toLocaleString()}` : null,
    source.last_error || null,
  ].filter(Boolean);
  return details.join(". ");
}

export function backendLabel({ hosted, backendPort } = {}) {
  if (hosted) return "Hosted Agent";
  if (backendPort) return `Local Agent ${backendPort}`;
  return null;
}

// This measures observed request success, not data accuracy or freshness.
export function sourceSuccessLabel(source) {
  const attempts = Number(source?.attempts);
  const rate = source?.error_rate;
  if (!source || source.enabled === false || !(attempts > 0) ||
      !["active", "degraded"].includes(source.status) ||
      typeof rate !== "number" || !Number.isFinite(rate) || rate < 0 || rate > 1) return "--";
  return `${Math.round((1 - rate) * 100)}%`;
}

export function providerLabels(provider = {}) {
  if (provider.configured === false) return { provider: "Not configured", model: "Unavailable" };
  return {
    provider: provider.name ? `${provider.name} (unverified)` : "Unverified",
    model: provider.active_model || provider.primary_model || "Unverified",
  };
}

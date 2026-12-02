import { randomBytes } from "node:crypto";

import type { PlusHandoffStatus } from "./plus.types.js";

const TITLES: Record<PlusHandoffStatus, string> = {
  connected: "GameVault+ connected",
  cancelled: "Sign-in cancelled",
  error: "Sign-in failed",
};

const MESSAGES: Record<PlusHandoffStatus, string> = {
  connected: "Your Phalcode account is connected. This window closes itself.",
  cancelled:
    "Sign-in was cancelled. You can close this window and try again whenever you are ready.",
  error:
    "Sign-in could not be completed. Close this window and try again, or check the server logs if it keeps happening.",
};

export function createPageNonce(): string {
  return randomBytes(16).toString("base64url");
}

/**
 * The only page that hands control back to the app. It contains no user data
 * and no tokens. The inline script is protected by a per-response CSP nonce.
 *
 * In popup mode the page broadcasts the token-free result on a same-origin
 * channel, attempts to close itself and never navigates the popup to the app.
 * The opener can therefore refresh even when cross-origin redirects have
 * severed `window.opener`. Full-window sign-in keeps the redirect fallback.
 */
export function handoffPage(
  status: PlusHandoffStatus,
  appOrigin: string,
  nonce: string,
  popup = false,
): string {
  const ok = status === "connected";
  const returnUrl = `${appOrigin}/gamevault-plus`;
  const popupScript = `(function () {
  try { window.history.replaceState({}, "", window.location.pathname); } catch (error) {}
  var result = { type: "gamevault:plus:auth", version: 1, ok: ${ok ? "true" : "false"}, reason: ${JSON.stringify(status)} };
  var origin = ${JSON.stringify(appOrigin)} || window.location.origin;
  try {
    if (window.opener) window.opener.postMessage(result, origin);
  } catch (error) {}
  try {
    var channel = new BroadcastChannel("gamevault-plus-auth");
    channel.postMessage(result);
    channel.close();
  } catch (error) {}
  try {
    localStorage.setItem("gamevault-plus-auth", JSON.stringify({ type: result.type, version: 1, ok: result.ok, reason: result.reason, at: Date.now() }));
    localStorage.removeItem("gamevault-plus-auth");
  } catch (error) {}
  window.setTimeout(function () { try { window.close(); } catch (error) {} }, 120);
})();`;
  const fullWindowScript = `(function () {
  try { window.history.replaceState({}, "", window.location.pathname); } catch (error) {}
  window.location.replace(${JSON.stringify(appOrigin)} + "/gamevault-plus?plus=" + ${JSON.stringify(status)});
})();`;
  const script = popup ? popupScript : fullWindowScript;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(TITLES[status])}</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; font-family: Inter, system-ui, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #11101e; color: #f5f6fa; }
  main { max-width: 30rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.25rem; margin: 0 0 .75rem; }
  p { color: #b2b4c7; line-height: 1.6; margin: 0 0 1.5rem; }
  a { color: #8d84ff; }
</style>
</head>
<body>
<main>
<h1>${escapeHtml(TITLES[status])}</h1>
<p>${escapeHtml(MESSAGES[status])}</p>
${popup ? "" : `<p><a href="${escapeHtml(returnUrl)}">Return to GameVault+</a></p>`}
</main>
<script nonce="${nonce}">${script}</script>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

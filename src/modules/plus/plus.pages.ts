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
 */
export function handoffPage(
  status: PlusHandoffStatus,
  appOrigin: string,
  nonce: string,
): string {
  const ok = status === "connected";
  const returnUrl = `${appOrigin}/gamevault-plus`;
  const script = `(function () {
  try { window.history.replaceState({}, "", window.location.pathname); } catch (error) {}
  var result = { type: "gamevault:plus:auth", version: 1, ok: ${ok ? "true" : "false"}, reason: ${JSON.stringify(status)} };
  var origin = ${JSON.stringify(appOrigin)} || window.location.origin;
  if (window.opener) {
    try { window.opener.postMessage(result, origin); } catch (error) {}
    window.setTimeout(function () { try { window.close(); } catch (error) {} }, 60);
  } else {
    window.location.replace(origin + "/gamevault-plus?plus=" + ${JSON.stringify(status)});
  }
})();`;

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
<p><a href="${escapeHtml(returnUrl)}">Return to GameVault+</a></p>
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

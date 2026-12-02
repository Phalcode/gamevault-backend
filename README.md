[![logo](https://gamevau.lt/img/logo-text-and-image-sbs.png)](https://gamevau.lt)

# GameVault Backend

## Introduction

**What is GameVault?**  
GameVault is an innovative gaming platform providing a self-hosted, source-available alternative to popular gaming platforms. It lets you and your friends enjoy DRM-free games stored on your file server in an organized way. Think of it as a self-hosted Steam. The project you are looking at right now is the backend server application.
  
**Learn More & Get Started**  
[You can learn more about the project and find useful guides and information on the official Website.](https://gamevau.lt)
  
## GameVault+ web sign-in

The web UI's GameVault+ tab signs in through the central Phalcode login broker in the Customer Backend. The GameVault server exposes the same-origin `/api/plus/*` routes itself:

- no separate service, `.env` or server configuration,
- no Keycloak client or secret on the GameVault server,
- a valid subscription is cached in an encrypted HttpOnly cookie,
- the cached licence keeps working while the server cannot reach Phalcode and after a restart.

The cookie key is generated once and stored in the database table
`gamevault_server_setting` under the env-style setting key
`GAMEVAULT_PLUS_COOKIE_KEY`. The database is already required by every
GameVault server, so no extra config volume is needed.

The same table now holds the server UUID under the setting key `SERVER_UUID`.
The old single-purpose `gamevault_server` table is migrated automatically and
then dropped. When `SERVER_UUID` is set as an environment variable, it is
authoritative and refreshes the stored value on startup; otherwise the stored
UUID is reused. New settings should use the same uppercase snake_case syntax as
environment variables.

If the database is unavailable during startup, the server falls back to
`AUTH_SEED`; a restart then only means signing in again.

## Persisted settings

On startup the server writes the settings that were explicitly provided through
environment variables, Docker secret files (`<NAME>_FILE`) or the YAML
configuration into `gamevault_server_setting`. Keys use environment-variable
syntax (`UPPER_SNAKE_CASE`).

- Environment variables win over YAML. The stored value is the effective value
  at startup, so changing an environment override updates the row on the next
  start.
- Defaults are not written. The table is intended as the future runtime
  configuration store; writing defaults on every start would overwrite runtime
  edits.
- Credential-like settings (`*_PASSWORD`, `*_SECRET`, `*_PRIVATE_KEY`,
  `*_SEED`, `*_API_KEY`) are not persisted. `METADATA_IGDB_CLIENT_ID` is treated
  as a credential as well.
- `SERVER_UUID` and `GAMEVAULT_PLUS_COOKIE_KEY` are managed by their own
  services and are not overwritten by the configuration snapshot.
- Arrays are stored as JSON; regular expressions are stored as their source.
- Settings that are no longer explicitly configured are not deleted; the row
  may be a future runtime value.
- The database values are persisted but not read back into the runtime
  configuration yet. This is groundwork for runtime configuration.

## Support 🤝

We're working hard in our free time to provide you, your friends, and families with the best self-hosted gaming experience.  
It would mean a lot to us if you could support us developers by [getting GameVault+](https://gamevau.lt/gamevault-plus).

Alternatively, you can support us by donating us some spare dollars on any of these platforms:

- [Ko-Fi](https://ko-fi.com/phalcode)
- [Liberapay](https://liberapay.com/Phalcode)
- [GitHub Sponsors](https://github.com/sponsors/Phalcode)
- [PayPal](https://paypal.me/phalcode)

**TIP FOR DONATORS:**  
If you connect your Discord account to Ko-Fi, you'll automatically receive the "@Supporters" role and permanently stand out in our Discord members list. If you donate through a different platform and want to obtain the role, simply send us a message with your receipt as proof that you're truly a Supporter. 🌟

## License 📜

**[CC BY-NC-SA 4.0](http://creativecommons.org/licenses/by-nc-sa/4.0/)**

This work is licensed under a [Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International License](http://creativecommons.org/licenses/by-nc-sa/4.0/).

This project is not and never was open-source. [Click here to learn why.](https://gamevau.lt/blog/2023/07/13/)

## Legal Disclaimer ⚖️

GameVault manages DRM-free games and is solely a tool to address this need. We are not responsible for the content or files users store or share.

When we say DRM-free games, we only mean games obtained legally. While GameVault can theoretically be used with illegally obtained games, we do not endorse or support piracy.

Users must be aware of and comply with copyright laws in their respective jurisdictions. We encourage responsible and legal use of GameVault. Unlawful use is strictly improper and unauthorized.

# RogiersJ - zebar-pack

Official RogiersJ Zebar pack.

Zebar loads the built SolidJS bar from `dist/glazewm.html`. Click its clock to
open the calendar, or the GitHub icon to see your notifications. The battery
indicator changes color below 20%.

After editing the source, run `pnpm install` and `pnpm build`
with Node.js 20.19+ or 22.12+, then reopen the bar in Zebar.

## Platform support

> [!IMPORTANT]
> GitHub notifications and health checks only work on **Windows** for now. The rest
> of the bar hasn't been tested on macOS or Linux.

**To do, super high priority: macOS and Linux support**

- [ ] Run `github.ps1` and `health.ps1`, or replacements for them, without Windows PowerShell.
- [ ] Store the GitHub token securely without Windows' own encryption (DPAPI).
- [ ] Open links in the browser without `rundll32`.
- [ ] Test the whole bar on macOS and Linux.

## GitHub notifications

The GitHub icon shows your unread count, refreshed every minute. Click it to
browse unread or all notifications, or to refresh them right away. Click a
notification to open it on GitHub. This needs a GitHub token.

### Create the token

1. Open <https://github.com/settings/tokens/new?scopes=notifications&description=zebar-github-notifications-only>.
   To get there by hand: Settings > Developer settings > Personal access tokens >
   Tokens (classic) > Generate new token (classic).
2. Pick an expiration date.
3. Select only the `notifications` scope. Don't add `repo`: it gives write access
   to your code, and the widget doesn't need it.
4. Generate the token and copy it. GitHub shows it only once.

It must be a **classic** token. The notifications API doesn't accept fine-grained
tokens. If your organization uses SAML single sign-on, also choose
"Configure SSO" next to the token and authorize that organization.

### Store the token

Click the GitHub icon in the bar. Without a token, the popup asks for one: paste it
and click Save. "Create token" there opens the page from step 1.

The token is saved in `%USERPROFILE%\.glzr\zebar-github-notifications-token.txt`,
outside this repository. Windows encrypts it for your account on this PC.

If the token expires or is rejected, the icon shows a `!` and the popup asks for a
new one. To remove the token, delete that file and revoke the token on GitHub.

## Health checks

The heart icon shows how many of your web apps and services are unhealthy, and
no badge when everything is fine. Click it to see every check, or to add, edit and
remove them.

The checks are saved in `%USERPROFILE%\.glzr\zebar-health-checks.json`. You can edit it
by hand; "Edit JSON" in the popup opens it. Changes are picked up at the next check.

```json
{
  "intervalSeconds": 60,
  "timeoutSeconds": 10,
  "checks": [
    { "name": "Website", "url": "https://example.com" },
    { "name": "Private API", "url": "https://api.example.com", "expectedStatus": 401 },
    { "name": "Postgres", "url": "tcp://localhost:5432" }
  ]
}
```

- `http://` and `https://` checks pass on any 2xx status, after following redirects.
  Set `expectedStatus` to a status, or a list like `[200, 401]`, to expect something else.
- `tcp://host:port` checks pass when something accepts the connection.
- `intervalSeconds` is at least 10.

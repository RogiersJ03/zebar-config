# RogiersJ - zebar-pack

Official RogiersJ Zebar pack.

Zebar loads the built SolidJS bar from `dist/glazewm.html`. Click its clock to
open the calendar, or the GitHub icon to see your notifications. The battery
indicator changes color below 20%.

After editing the bar, calendar or GitHub source, run `pnpm install` and `pnpm build`
with Node.js 20.19+ or 22.12+, then reopen the bar in Zebar.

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

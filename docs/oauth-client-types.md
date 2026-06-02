# OAuth Client Types

Ship OAuth apps have an explicit `client_type`:

- `confidential`: server-side web apps and services that can keep a `client_secret` private.
- `public`: native apps, CLIs, device clients, and other distributed software that cannot keep a static secret private.

Choose `confidential` for hosted applications where the token exchange happens on infrastructure you control. Confidential clients receive a one-time `client_secret` during registration and must send it to `/oauth/token` for authorization-code and refresh-token grants.

Choose `public` for CLI or device-login clients. Public clients do not receive a client secret and must not send one to `/oauth/token`. Their refresh tokens rotate on every refresh. If an already-rotated public refresh token is reused, Ship revokes the whole refresh-token family and the client must start a fresh login.

Device Authorization Grant clients must be registered as `public`. Developer portal web apps and grader/reviewer apps should remain `confidential`.
